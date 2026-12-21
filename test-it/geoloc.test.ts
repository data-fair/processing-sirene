import type { ProcessingConfig } from '../types/processingConfig/index.ts'
import { strict as assert } from 'node:assert'
import { describe, it, afterEach } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { parse } from 'csv-parse/sync'
import { parquetWriteBuffer } from 'hyparquet-writer'
import * as sirenePlugin from '../index.ts'
import { includes, geolocOptions } from '../lib/geoloc.ts'

type Line = Record<string, any>
const fileUrl = 'https://static.data.gouv.fr/november.parquet'
const key = '_siret_coords'
const siret = (n: number) => String(n).padStart(14, '0')
const filler = 900000

// simulates the two datasets and the extension that copies the positions into the Sirene dataset
const fakePlatform = (opts: { api?: Line[], parquet?: Line[], onImport?: (nbPositions: number) => unknown, maxBulkLines?: number, failures?: number, conflicts?: number } = {}) => {
  const sirene = new Map<string, Line>()
  const geoloc = new Map<string, Line>()
  const calls: string[] = []
  // highest number of bulks sent at the same time, by action
  const parallel: Record<string, number> = {}
  const pending: Record<string, number> = {}
  const logs: string[] = []
  const meta: Line = { id: 'geoloc', isRest: true, primaryKey: ['siret'], finalizedAt: '2999-01-01T00:00:00.000Z', extras: { other: 1 }, schema: ['siret', 'x', 'y_latitude', 'x_longitude', 'qualite_xy'].map(key => ({ key })) }
  const deferred = new Map<string, Line>()
  const extend = (line: Line) => {
    const position = geoloc.get(line.siret) ?? deferred.get(line.siret)
    line[`${key}.y_latitude`] = position?.y_latitude
    line[`${key}.x_longitude`] = position?.x_longitude
    line[`${key}.qualite_xy`] = position?.qualite_xy
  }
  const masked = (l: Line) => l.statutDiffusionEtablissement === 'P' || l.statutDiffusionUniteLegale === 'P'
  const lines = (id: string, params: Line) => {
    let results = [...(id === 'sirene' ? sirene : geoloc).values()]
    if (params.qs) results = results.filter(masked)
    if (params[`${key}.y_latitude_exists`]) results = results.filter(l => l[`${key}.y_latitude`] !== undefined)
    if (params.siret_in) results = results.filter(l => params.siret_in.split(',').includes(l.siret))
    if (params.siret_starts) results = results.filter(l => l.siret.startsWith(params.siret_starts))
    if (params._updatedAt_gte) results = results.filter(l => l._updatedAt >= params._updatedAt_gte && l._updatedAt <= params._updatedAt_lte)
    // tiny pages exercise the pagination of the large reads
    const pageSize = params.size >= 1000 ? 2 : params.size
    const from = params.from ?? 0
    const page = results.slice(from, from + pageSize)
    const next = pageSize && from + pageSize < results.length ? { id, params: { ...params, from: from + pageSize } } : undefined
    return { total: results.length, results: page.map(l => ({ ...l })), next }
  }
  const axios = {
    get: async (url: any, config: any = {}) => {
      if (url.params) return { data: lines(url.id, url.params) }
      if (url.startsWith('https://api.insee.fr/')) return { data: { header: { total: 1, curseur: '*', curseurSuivant: '*' }, etablissements: structuredClone(opts.api ?? []) } }
      if (url.startsWith('https://www.data.gouv.fr/')) return { data: { resource: { url: fileUrl, last_modified: '2026-11-23' } } }
      if (url === fileUrl) {
        calls.push('download')
        const columns = ['siret', 'x', 'y_latitude', 'x_longitude', 'qualite_xy'].map(name => ({ name, data: opts.parquet!.map(l => l[name]), type: ['siret', 'qualite_xy'].includes(name) ? 'STRING' as const : 'FLOAT' as const }))
        return { data: Readable.from([Buffer.from(parquetWriteBuffer({ columnData: columns, rowGroupSize: 2 }))]) }
      }
      if (url === 'api/v1/datasets/sirene') return { data: { id: 'sirene', title: 'Sirene', extensions: [{ active: true, remoteService: 'dataset:geoloc', propertyPrefix: key, select: ['y_latitude', 'x_longitude', 'qualite_xy'] }] } }
      if (url === 'api/v1/datasets/geoloc') return { data: structuredClone(meta) }
      if (url === 'api/v1/datasets/sirene/lines' && config.params.sort) return { data: { results: [] } }
      const match = url.match(/^api\/v1\/datasets\/(\w+)\/lines$/)
      if (match) return { data: lines(match[1], config.params) }
      throw new Error('unexpected GET ' + url)
    },
    patch: async (url: string, body: any) => { assert.equal(url, 'api/v1/datasets/geoloc'); Object.assign(meta, structuredClone(body)) },
    post: async (url: string, body: any, config: any) => {
      const id = url.split('/')[3]
      const dataset = id === 'sirene' ? sirene : geoloc
      const type = config.headers['content-type']
      const { gunzipSync } = await import('node:zlib')
      const items: Line[] = type === 'application/x-ndjson'
        ? body.toString().trim().split('\n').map((l: string) => JSON.parse(l))
        : parse(type === 'text/csv+gzip' ? gunzipSync(body) : body, { columns: true, cast: (v, c) => v === '' ? undefined : ['x', 'y_latitude', 'x_longitude'].includes(String(c.column)) && !c.header ? Number(v) : v })
      const inRequest = !config.params?.async && items.length < (opts.maxBulkLines ?? 2000)
      const res = { nbOk: 0, nbNotModified: 0, nbErrors: 0, errors: [] as any[], indexedAt: inRequest ? 'now' : undefined }
      if (!items.length) return { data: res }
      const action = `${id} ${items[0]._action ?? 'upsert'}`
      pending[action] = (pending[action] ?? 0) + 1
      parallel[action] = Math.max(parallel[action] ?? 0, pending[action])
      await new Promise(resolve => setImmediate(resolve))
      pending[action]--
      // data-fair lists at most 50 errors
      const fail = (error: Line) => { res.nbErrors++; if (res.errors.length < 50) res.errors.push(error) }
      // the empty patches that only detect the deferred bulks hit the filler lines
      if (!items.every(i => Number(i.siret) >= filler)) calls.push(`${id} ${items[0]._action ?? 'upsert'} ${items.map(i => Number(i.siret)).join(',')}`)
      items.forEach(({ _action, ...item }, line) => {
        if (opts.failures && _action === 'delete' && items.length > 50 && line >= items.length - opts.failures) { fail({ line, status: 500, error: 'write failed' }); return }
        if (!_action && config.params?.async && opts.conflicts && line === 0) { opts.conflicts--; fail({ line, status: 500, error: 'erreur dans la gestion des conflits de données insérées' }); return }
        if (_action && !dataset.has(item.siret)) { fail({ line, status: 404, error: 'ligne non trouvée' }); return }
        res.nbOk++
        if (_action === 'delete') {
          if (!inRequest) deferred.set(item.siret, dataset.get(item.siret)!)
          dataset.delete(item.siret)
          return
        }
        const previous = dataset.get(item.siret)
        // an unchanged line keeps its _updatedAt
        const unchanged = !_action && previous && Object.keys(item).every(k => previous[k] === item[k])
        if (unchanged || _action === 'patch') res.nbNotModified++
        const value = _action === 'patch' || unchanged ? previous! : { ...item, _updatedAt: new Date().toISOString() }
        dataset.set(item.siret, value)
        if (id === 'sirene' && (_action !== 'patch' || inRequest)) extend(value)
      })
      if (res.nbErrors === items.length) throw Object.assign(new Error('400'), { status: 400, response: { status: 400, data: res } })
      if (config.params?.async) await opts.onImport?.(geoloc.size)
      return { data: res }
    }
  }
  const logFn = (level: string) => async (...args: unknown[]) => { logs.push(`${level} ${args.join(' ')}`) }
  const addSirene = (n: number, status: string, uniteLegale = status) => {
    const line = { siret: siret(n), statutDiffusionEtablissement: status, statutDiffusionUniteLegale: uniteLegale }
    extend(line)
    sirene.set(line.siret, line)
  }
  const addGeoloc = (n: number, lat = 48) => geoloc.set(siret(n), { siret: siret(n), y_latitude: lat, x_longitude: 2, qualite_xy: '11', _updatedAt: '2020-01-01T00:00:00.000Z' })
  for (let n = filler; n < filler + 50; n++) addSirene(n, 'O')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirene-'))
  const run = () => sirenePlugin.run({
    processingConfig: { datasetMode: 'update', dataset: { id: 'sirene' }, geolocDataset: { id: 'geoloc' }, apiSireneAccessToken: 'key' } as ProcessingConfig,
    axios,
    tmpDir,
    log: { step: logFn('step'), task: logFn('task'), progress: logFn('progress'), info: logFn('info'), debug: logFn('debug'), warning: logFn('warning'), error: logFn('error') }
  } as never)
  return { sirene, geoloc, calls, parallel, logs, meta, run, addSirene, addGeoloc, tmpDir }
}

const position = (n: number, lat = 48, qualite = '11') => ({ siret: siret(n), x: 1.5, y_latitude: lat, x_longitude: 2, qualite_xy: qualite })
const lat = (line?: Line) => line?.[`${key}.y_latitude`]

describe('geolocation dataset', () => {
  let platform: ReturnType<typeof fakePlatform>
  afterEach(() => { if (platform) fs.rmSync(platform.tmpDir, { recursive: true, force: true }) })

  it('should delete the position before writing an establishment that became masked', async () => {
    const etab = (n: number, status: string) => ({ siret: siret(n), statutDiffusionEtablissement: status, uniteLegale: { statutDiffusionUniteLegale: status }, adresseEtablissement: {}, periodesEtablissement: [] })
    platform = fakePlatform({ api: [etab(1, 'P'), etab(2, 'O')], parquet: [position(2)] })
    platform.addGeoloc(1); platform.addGeoloc(2)
    await platform.run()
    assert.deepEqual(platform.calls.slice(0, 2), ['geoloc delete 1', 'sirene upsert 1,2'])
    assert.equal(lat(platform.sirene.get(siret(1))), undefined)
    assert.equal(lat(platform.sirene.get(siret(2))), 48)
  })

  it('should remove the positions already shown, when either status is masked', async () => {
    platform = fakePlatform({ parquet: [position(4)] })
    for (const n of [1, 2, 3, 4]) platform.addGeoloc(n)
    platform.addSirene(1, 'P'); platform.addSirene(2, 'O', 'P'); platform.addSirene(3, 'P', 'O'); platform.addSirene(4, 'O')
    await platform.run()
    assert.deepEqual([1, 2, 3, 4].map(n => lat(platform.sirene.get(siret(n)))), [undefined, undefined, undefined, 48])
    assert.deepEqual([...platform.geoloc.keys()], [siret(4)])
  })

  it('should import a new file without the masked establishments, then refresh only the moved ones', async () => {
    platform = fakePlatform({ parquet: [position(1), position(2), position(3, 48.71135330200195), position(4), position(5, 50)] })
    platform.addGeoloc(4); platform.addGeoloc(5)
    platform.addSirene(1, 'P'); platform.addSirene(3, 'O'); platform.addSirene(4, 'O'); platform.addSirene(5, 'O')
    await platform.run()
    assert.equal(platform.geoloc.has(siret(1)), false)
    assert.equal(platform.geoloc.get(siret(3))?.y_latitude, 48.711353)
    assert.equal(platform.meta.extras.other, 1)
    assert.equal(platform.meta.extras.sireneGeoloc.nextStep, undefined)

    platform.calls.length = 0
    await platform.run()
    assert.deepEqual(platform.calls.sort(), ['sirene patch 3', 'sirene patch 5'])
    assert.equal(lat(platform.sirene.get(siret(5))), 50)
    assert.deepEqual(platform.meta.extras.sireneGeoloc, { url: fileUrl })

    platform.calls.length = 0
    await platform.run()
    assert.deepEqual(platform.calls, [])
  })

  it('should refresh the lines one by one when data-fair defers the bulks', async () => {
    platform = fakePlatform({ parquet: [position(1), position(2), position(3)], maxBulkLines: 2 })
    for (const n of [1, 2, 3]) platform.addSirene(n, 'O')
    platform.addSirene(9, 'P')
    await platform.run()
    await platform.run()
    assert.deepEqual([1, 2, 3].map(n => lat(platform.sirene.get(siret(n)))), [48, 48, 48])
  })

  it('should wait for the indexing before passing on the positions', async () => {
    platform = fakePlatform({ parquet: [position(3)] })
    platform.addSirene(8, 'O'); platform.addSirene(9, 'P'); platform.addSirene(3, 'O')
    await platform.run()
    platform.meta.finalizedAt = '2020-01-01T00:00:00.000Z'
    await platform.run()
    assert.equal(lat(platform.sirene.get(siret(3))), undefined)
    assert.ok(platform.meta.extras.sireneGeoloc.changedFrom)
  })

  it('should resume an interrupted import', async () => {
    platform = fakePlatform({ parquet: [1, 2, 3, 4].map(n => position(n)), onImport: async (nb) => { if (nb === 2) await sirenePlugin.stop() } })
    platform.addSirene(9, 'P')
    await platform.run()
    assert.equal(platform.meta.extras.sireneGeoloc.nextStep, 1)
    await platform.run()
    assert.equal(platform.geoloc.size, 4)
    assert.ok(platform.calls.includes('geoloc upsert 3,4'))
    assert.equal(platform.calls.filter(c => c === 'geoloc upsert 1,2').length, 1)
  })

  it('should not import anything without the list of the masked establishments', async () => {
    platform = fakePlatform({ parquet: [position(1)] })
    await assert.rejects(platform.run(), /no establishment in partial diffusion/)
    assert.equal(platform.geoloc.size, 0)
  })

  it('should remove the positions missing from the new file, in both datasets', async () => {
    platform = fakePlatform({ parquet: [position(1), position(2), position(3)] })
    for (const n of [1, 2, 8]) platform.addGeoloc(n)
    platform.addSirene(8, 'O'); platform.addSirene(9, 'P')
    await platform.run()
    assert.deepEqual([...platform.geoloc.keys()], [1, 2, 3].map(siret))
    assert.equal(lat(platform.sirene.get(siret(8))), undefined)
  })

  it('should remove the missing positions from both datasets when data-fair defers the bulks', async () => {
    platform = fakePlatform({ parquet: Array.from({ length: 20 }, (_, i) => position(i + 1)), maxBulkLines: 2 })
    for (const n of [1, 2, ...Array.from({ length: 16 }, (_, i) => i + 5), 28, 29]) platform.addGeoloc(n)
    for (const n of [1, 28, 29]) platform.addSirene(n, 'O')
    platform.addSirene(9, 'P')
    await platform.run()
    assert.deepEqual([1, 28, 29].map(n => lat(platform.sirene.get(siret(n)))), [48, undefined, undefined])
  })

  for (const [crashAt, when] of [[6, 'between 2 saves'], [2, 'before its first save']] as const) {
    it(`should pass on the lines written before a crash of the import, ${when}`, async () => {
      const saveEveryGroups = geolocOptions.saveEveryGroups
      geolocOptions.saveEveryGroups = 2
      let crashed = false
      platform = fakePlatform({
        parquet: Array.from({ length: 10 }, (_, i) => position(i + 1)),
        onImport: (nb) => { if (nb === crashAt && !crashed) { crashed = true; throw new Error('simulated crash') } }
      })
      for (let n = 1; n <= 10; n++) platform.addSirene(n, 'O')
      platform.addSirene(99, 'P')
      try {
        await assert.rejects(platform.run(), /simulated crash/)
        await platform.run()
        await platform.run()
      } finally {
        geolocOptions.saveEveryGroups = saveEveryGroups
      }
      assert.deepEqual(Array.from({ length: 10 }, (_, i) => lat(platform.sirene.get(siret(i + 1)))), Array(10).fill(48))
    })
  }

  it('should pass on a change of the quality alone', async () => {
    platform = fakePlatform({ parquet: [position(1, 48, '21')] })
    platform.addGeoloc(1)
    platform.addSirene(1, 'O'); platform.addSirene(9, 'P')
    await platform.run()
    await platform.run()
    assert.equal(platform.sirene.get(siret(1))?.[`${key}.qualite_xy`], '21')
  })

  it('should refresh in parallel bulks, and never delete in parallel', async () => {
    platform = fakePlatform({ parquet: [position(500)] })
    for (let n = 1; n <= 400; n++) { platform.addGeoloc(n); platform.addSirene(n, 'P') }
    await platform.run()
    assert.deepEqual(platform.parallel, { 'sirene patch': geolocOptions.parallelBulks, 'geoloc delete': 1, 'geoloc upsert': 1 })
    assert.equal([...platform.sirene.values()].filter(l => lat(l) !== undefined).length, 0)
    assert.deepEqual([...platform.geoloc.keys()], [siret(500)])
  })

  for (const importBulk of [1, 2]) {
    it(`should import in parallel bulks of ${importBulk} and send again the ones rejected by a conflict`, async () => {
      const previous = geolocOptions.importBulk
      geolocOptions.importBulk = importBulk
      platform = fakePlatform({ parquet: Array.from({ length: 6 }, (_, i) => position(i + 1)), conflicts: 3 })
      platform.addSirene(9, 'P')
      try { await platform.run() } finally { geolocOptions.importBulk = previous }
      assert.equal(platform.geoloc.size, 6)
      assert.equal(platform.parallel['geoloc upsert'], 2 / importBulk)
      assert.ok(platform.logs.some(l => l.includes('6 positions created or modified')))
    })
  }

  it('should give up when a bulk is always rejected', async () => {
    platform = fakePlatform({ parquet: [position(1), position(2)], conflicts: 100 })
    platform.addSirene(9, 'P')
    await assert.rejects(platform.run(), /lines rejected by data-fair/)
    assert.equal(platform.meta.extras.sireneGeoloc.nextStep, 0)
  })

  it('should send again in small bulks the deletions whose errors are not all listed', async () => {
    // 60 positions already missing, and 3 deletions that fail only in the large bulk
    platform = fakePlatform({ parquet: [position(500)], failures: 3 })
    for (let n = 1; n <= 100; n++) { platform.addGeoloc(n); platform.addSirene(n, 'P') }
    for (let n = 1; n <= 60; n++) platform.geoloc.delete(siret(n))
    await platform.run()
    assert.deepEqual([...platform.geoloc.keys()], [siret(500)])
    assert.equal([...platform.sirene.values()].filter(l => lat(l) !== undefined).length, 0)
  })

  it('should not ignore an error hidden behind 50 missing lines', async () => {
    const smallBulk = geolocOptions.smallBulk
    geolocOptions.smallBulk = 100
    const etab = (n: number) => ({ siret: siret(n), statutDiffusionEtablissement: 'P', uniteLegale: { statutDiffusionUniteLegale: 'P' }, adresseEtablissement: {}, periodesEtablissement: [] })
    platform = fakePlatform({ api: Array.from({ length: 60 }, (_, i) => etab(i + 1)), parquet: [position(1)], failures: 1 })
    try {
      await assert.rejects(platform.run(), /lines rejected by data-fair/)
    } finally {
      geolocOptions.smallBulk = smallBulk
    }
  })

  it('should detect a deferral threshold above 2 lines', async () => {
    platform = fakePlatform({ parquet: Array.from({ length: 40 }, (_, i) => position(i + 1)), maxBulkLines: 30 })
    for (let n = 1; n <= 40; n++) platform.addSirene(n, 'O')
    platform.addSirene(99, 'P')
    await platform.run()
    await platform.run()
    assert.ok(platform.logs.some(l => l.includes('data-fair defers the bulks')))
    assert.deepEqual(Array.from({ length: 40 }, (_, i) => lat(platform.sirene.get(siret(i + 1)))), Array(40).fill(48))
  })

  it('should refuse a file with columns missing from the dataset', async () => {
    platform = fakePlatform({ parquet: [position(1)] })
    platform.meta.schema = [{ key: 'siret' }]
    platform.addSirene(9, 'P')
    await assert.rejects(platform.run(), /missing from the geolocation dataset: x, y_latitude/)
  })

  it('should refuse a file much smaller than the dataset', async () => {
    platform = fakePlatform({ parquet: [position(1)] })
    for (const n of [1, 2, 3]) platform.addGeoloc(n)
    platform.addSirene(9, 'P')
    await assert.rejects(platform.run(), /looks incomplete/)
    assert.equal(platform.geoloc.size, 3)
  })

  it('should refuse a file dataset', async () => {
    platform = fakePlatform()
    platform.meta.isRest = false
    await assert.rejects(platform.run(), /must be editable/)
  })

  it('should search in a sorted list', () => {
    const sorted = new Float64Array([1, 5, 94769819700011])
    assert.ok(includes(sorted, '94769819700011') && includes(sorted, '00000000000001'))
    assert.ok(!includes(sorted, '2') && !includes(new Float64Array(0), '1'))
  })
})
