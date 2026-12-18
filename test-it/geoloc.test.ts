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
import { includes } from '../lib/geoloc.ts'

type Line = Record<string, any>
const fileUrl = 'https://static.data.gouv.fr/november.parquet'
const key = '_siret_coords'
const siret = (n: number) => String(n).padStart(14, '0')

// simulates the two datasets and the extension that copies the positions into the Sirene dataset
const fakePlatform = (opts: { api?: Line[], parquet?: Line[], onImport?: (nbPositions: number) => unknown, maxBulkLines?: number } = {}) => {
  const sirene = new Map<string, Line>()
  const geoloc = new Map<string, Line>()
  const calls: string[] = []
  const logs: string[] = []
  const meta: Line = { id: 'geoloc', isRest: true, primaryKey: ['siret'], finalizedAt: '2999-01-01T00:00:00.000Z', extras: { other: 1 } }
  const deferred = new Map<string, Line>()
  const extend = (line: Line) => {
    const position = geoloc.get(line.siret) ?? deferred.get(line.siret)
    line[`${key}.y_latitude`] = position?.y_latitude
    line[`${key}.x_longitude`] = position?.x_longitude
  }
  const masked = (l: Line) => l.statutDiffusionEtablissement === 'P' || l.statutDiffusionUniteLegale === 'P'
  const lines = (id: string, params: Line) => {
    let results = [...(id === 'sirene' ? sirene : geoloc).values()]
    if (params.qs) results = results.filter(masked)
    if (params[`${key}.y_latitude_exists`]) results = results.filter(l => l[`${key}.y_latitude`] !== undefined)
    if (params.siret_in) results = results.filter(l => params.siret_in.split(',').includes(l.siret))
    if (params.siret_starts) results = results.filter(l => l.siret.startsWith(params.siret_starts))
    if (params._updatedAt_gte) results = results.filter(l => l._updatedAt >= params._updatedAt_gte && l._updatedAt <= params._updatedAt_lte)
    const page = results.slice(params.from ?? 0, (params.from ?? 0) + Math.min(params.size, 2))
    const next = params.size && (params.from ?? 0) + 2 < results.length ? { id, params: { ...params, from: (params.from ?? 0) + 2 } } : undefined
    return { total: results.length, results: page.map(l => ({ ...l })), next }
  }
  const axios = {
    get: async (url: any, config: any = {}) => {
      if (url.params) return { data: lines(url.id, url.params) }
      if (url.startsWith('https://api.insee.fr/')) return { data: { header: { total: 1, curseur: '*', curseurSuivant: '*' }, etablissements: structuredClone(opts.api ?? []) } }
      if (url.startsWith('https://www.data.gouv.fr/')) return { data: { resource: { url: fileUrl, last_modified: '2026-11-23' } } }
      if (url === fileUrl) {
        calls.push('download')
        const columns = ['siret', 'x', 'y_latitude', 'x_longitude'].map(name => ({ name, data: opts.parquet!.map(l => l[name]), type: name === 'siret' ? 'STRING' as const : 'FLOAT' as const }))
        return { data: Readable.from([Buffer.from(parquetWriteBuffer({ columnData: columns, rowGroupSize: 2 }))]) }
      }
      if (url === 'api/v1/datasets/sirene') return { data: { id: 'sirene', title: 'Sirene', extensions: [{ active: true, remoteService: 'dataset:geoloc', propertyPrefix: key }] } }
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
      const res = { nbOk: 0, nbErrors: 0, errors: [] as any[], indexedAt: inRequest ? 'now' : undefined }
      if (!items.length) return { data: res }
      calls.push(`${id} ${items[0]._action ?? 'upsert'} ${items.map(i => Number(i.siret)).join(',')}`)
      items.forEach(({ _action, ...item }, line) => {
        if (_action && !dataset.has(item.siret)) { res.nbErrors++; res.errors.push({ line, status: 404, error: 'ligne non trouvée' }); return }
        res.nbOk++
        if (_action === 'delete') {
          if (!inRequest) deferred.set(item.siret, dataset.get(item.siret)!)
          dataset.delete(item.siret)
          return
        }
        const value = _action === 'patch' ? dataset.get(item.siret)! : { ...item, _updatedAt: new Date().toISOString() }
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
  const addGeoloc = (n: number, lat = 48) => geoloc.set(siret(n), { siret: siret(n), y_latitude: lat, x_longitude: 2, _updatedAt: '2020-01-01T00:00:00.000Z' })
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sirene-'))
  const run = () => sirenePlugin.run({
    processingConfig: { datasetMode: 'update', dataset: { id: 'sirene' }, geolocDataset: { id: 'geoloc' }, apiSireneAccessToken: 'key' } as ProcessingConfig,
    axios,
    tmpDir,
    log: { step: logFn('step'), task: logFn('task'), progress: logFn('progress'), info: logFn('info'), debug: logFn('debug'), warning: logFn('warning'), error: logFn('error') }
  } as never)
  return { sirene, geoloc, calls, logs, meta, run, addSirene, addGeoloc, tmpDir }
}

const position = (n: number, lat = 48) => ({ siret: siret(n), x: 1.5, y_latitude: lat, x_longitude: 2 })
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
    // the patch of the first 2 lines only detects the deferred bulks
    assert.deepEqual(platform.calls, ['sirene patch 1,3', 'sirene patch 5'])
    assert.equal(lat(platform.sirene.get(siret(5))), 50)
    assert.deepEqual(platform.meta.extras.sireneGeoloc, { url: fileUrl })

    platform.calls.length = 0
    await platform.run()
    assert.deepEqual(platform.calls, ['sirene patch 1,3'])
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
