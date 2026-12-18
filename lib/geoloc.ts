import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { stringify } from 'csv-stringify/sync'
import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import type { ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'
import type { BulkResult, Etablissement } from './etablissements.ts'
import { isStopped, withRetry } from './run-utils.ts'

type Context = Pick<ProcessingContext<ProcessingConfig>, 'axios' | 'log' | 'tmpDir'>

/** Progress of the monthly import, kept in the extras of the geolocation dataset */
export type GeolocState = {
  /** url of the last INSEE file read, it changes with every publication */
  url?: string
  /** first step not done yet (row groups, then removal of the missing positions), undefined once the file is entirely imported */
  nextStep?: number
  /** period of the imported lines not yet passed on to the Sirene dataset */
  changedFrom?: string
  changedTo?: string
}

export type Geoloc = {
  id: string
  state: GeolocState
  finalizedAt?: string
  /** prefix of the columns added to the Sirene dataset by the extension based on the geolocation dataset */
  extensionKey?: string
  /** establishments in partial diffusion read by this run, data-fair may not have indexed them yet */
  masked: Set<string>
  /** data-fair defers the bulks of several lines */
  deferredBulks: boolean
}

const resourceUrl = 'https://www.data.gouv.fr/api/2/datasets/resources/672007af-0146-491f-835c-8314d63fa44e/'
const stateKey = 'sireneGeoloc'
const maskedQuery = 'statutDiffusionEtablissement:P OR statutDiffusionUniteLegale:P'

export const geolocOptions = {
  /** data-fair extends and indexes again, in the request, only the lines of a bulk under 2000 lines and 200 kB */
  smallBulk: 1000,
  parallelLines: 5,
  importBulk: 10000,
  saveEveryGroups: 20,
  /** an import that takes longer goes on at the next run, so that the daily update is not delayed */
  importMaxMs: 10 * 60 * 60 * 1000,
  /** above this number of changed lines, a full update of the extension is cheaper */
  maxPropagated: 1000000
}

export const isMasked = (etab: Etablissement) =>
  etab.statutDiffusionEtablissement === 'P' || etab.statutDiffusionUniteLegale === 'P'

const chunks = function * <T> (items: T[], size: number) {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size)
}

/** Lines of a dataset, page by page */
async function * linesPages (axios: Context['axios'], datasetId: string, params: Record<string, unknown>) {
  let res = (await axios.get(`api/v1/datasets/${datasetId}/lines`, { params })).data
  while (res.results.length) {
    yield res as { total?: number, results: Record<string, any>[] }
    if (!res.next) return
    res = (await axios.get(res.next)).data
  }
}

const checkBulk = (res: BulkResult, what: string, ignoreMissing = false) => {
  if (!res.nbErrors) return
  const errors = (res.errors ?? []).filter(e => !(ignoreMissing && e.status === 404))
  if (errors.length || !ignoreMissing) throw new Error(`${what}: ${res.nbErrors} lines rejected by data-fair, ${JSON.stringify(errors.slice(0, 5))}`)
}

type Action = 'delete' | 'patch'

const sendBulk = async ({ axios, log }: Context, datasetId: string, action: Action, sirets: string[]) => {
  const body = Buffer.from(sirets.map(siret => JSON.stringify({ _action: action, siret })).join('\n') + '\n')
  let res: BulkResult
  try {
    res = (await withRetry(() => axios.post(`api/v1/datasets/${datasetId}/_bulk_lines`, body, { headers: { 'content-type': 'application/x-ndjson' } }), log)).data
  } catch (err: any) {
    // data-fair answers 400, with the same summary, when no line of the bulk was accepted
    res = err.response?.data ?? err.data
    if (!res?.nbErrors) throw err
  }
  checkBulk(res, `${action} in ${datasetId}`, true)
  return res
}

/**
 * Send actions that data-fair must process in the request: `indexedAt` in the response. Above ES_MAX_BULK_LINES,
 * which some deployments lower to 2, the bulks are deferred: the lines have to be sent one by one.
 */
const sendNow = async (context: Context, geoloc: Geoloc, datasetId: string, action: Action, sirets: string[]) => {
  const size = geoloc.deferredBulks ? 1 : geolocOptions.smallBulk
  const parallel = geoloc.deferredBulks ? geolocOptions.parallelLines : 1
  for (const group of chunks([...chunks(sirets, size)], parallel)) {
    await Promise.all(group.map(async chunk => {
      const res = await sendBulk(context, datasetId, action, chunk)
      if (res.nbOk && !res.indexedAt) throw new Error(`data-fair deferred the ${action} of ${chunk.length} lines in ${datasetId}`)
    }))
  }
}

/** Delete the positions of these establishments, the missing ones are ignored */
export const deletePositions = (context: Context, geoloc: Geoloc, sirets: string[]) => sendNow(context, geoloc, geoloc.id, 'delete', sirets)

/** An empty patch does not change the line, but data-fair applies its extensions again */
const refreshLines = (context: Context, geoloc: Geoloc, sireneId: string, sirets: string[]) => sendNow(context, geoloc, sireneId, 'patch', sirets)

/** Tested with an empty patch, that does not change anything */
const hasDeferredBulks = async (context: Context, sireneId: string) => {
  const lines = (await context.axios.get(`api/v1/datasets/${sireneId}/lines`, { params: { select: 'siret', size: 2 } })).data.results
  if (lines.length < 2) return false
  const res = await sendBulk(context, sireneId, 'patch', lines.map((l: any) => l.siret))
  return !!res.nbOk && !res.indexedAt
}

export const openGeoloc = async (context: Context, geolocId: string, sirene: { id: string, extensions?: any[] }): Promise<Geoloc> => {
  const { axios, log } = context
  const dataset = (await axios.get(`api/v1/datasets/${geolocId}`)).data
  if (!dataset.isRest || dataset.primaryKey?.join() !== 'siret') {
    throw new Error(`the geolocation dataset "${geolocId}" must be editable, with "siret" as its primary key`)
  }
  const extension = sirene.extensions?.find(e => e.active && e.remoteService === `dataset:${geolocId}`)
  if (!extension) await log.warning('the Sirene dataset is not extended with the geolocation dataset, the positions will not be passed on to it')
  else if (extension.autoUpdate) await log.warning('the automatic update of the geolocation extension should be disabled on the Sirene dataset: it reads every line again after each change, this processing only updates the lines concerned')
  const deferredBulks = await hasDeferredBulks(context, sirene.id)
  if (deferredBulks) await log.info('data-fair defers the bulks, the targeted updates are sent one by one')
  return { id: geolocId, deferredBulks, state: dataset.extras?.[stateKey] ?? {}, finalizedAt: dataset.finalizedAt, extensionKey: extension?.propertyPrefix, masked: new Set() }
}

const saveState = async ({ axios, log }: Context, geoloc: Geoloc) => {
  const extras = (await axios.get(`api/v1/datasets/${geoloc.id}`)).data.extras
  await withRetry(() => axios.patch(`api/v1/datasets/${geoloc.id}`, { extras: { ...extras, [stateKey]: geoloc.state } }), log)
}

/** Remove the positions still shown on establishments in partial diffusion */
export const removeMaskedPositions = async (context: Context, geoloc: Geoloc, sireneId: string) => {
  if (!geoloc.extensionKey) return
  const { axios, log } = context
  await log.step('Positions of the establishments in partial diffusion')
  const sirets: string[] = []
  const params = { select: 'siret', size: 10000, qs: maskedQuery, [`${geoloc.extensionKey}.y_latitude_exists`]: true }
  for await (const page of linesPages(axios, sireneId, params)) sirets.push(...page.results.map(l => l.siret))
  await log.info(`${sirets.length} positions to remove`)
  if (!sirets.length) return
  const task = 'removal of the positions'
  await log.task(task)
  let nbDone = 0
  for (const chunk of chunks(sirets, geolocOptions.smallBulk)) {
    if (isStopped()) return
    await deletePositions(context, geoloc, chunk)
    await refreshLines(context, geoloc, sireneId, chunk)
    nbDone += chunk.length
    await log.progress(task, nbDone, sirets.length)
  }
}

/** Sorted typed array: a Set of millions of strings would take hundreds of MB */
const sortedSirets = async (pages: AsyncIterable<Record<string, any>[]>) => {
  let sirets = new Float64Array(1000000)
  let length = 0
  for await (const lines of pages) {
    if (length + lines.length > sirets.length) {
      const larger = new Float64Array(sirets.length * 2)
      larger.set(sirets)
      sirets = larger
    }
    for (const line of lines) sirets[length++] = Number(line.siret)
  }
  return sirets.subarray(0, length).sort()
}

async function * maskedPages ({ axios }: Context, sireneId: string) {
  for await (const page of linesPages(axios, sireneId, { select: 'siret', size: 10000, qs: maskedQuery })) yield page.results
}

export const includes = (sorted: Float64Array, siret: string) => {
  const value = Number(siret)
  let low = 0
  let high = sorted.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (sorted[middle] === value) return true
    if (sorted[middle] < value) low = middle + 1
    else high = middle - 1
  }
  return false
}

// the INSEE parquet holds 32 bits numbers: hide the noise of their conversion
const decimals: Record<string, number> = { x: 2, y: 2, distance_precision: 2, y_latitude: 6, x_longitude: 6 }
const roundLine = (line: Record<string, any>) => {
  for (const [key, nb] of Object.entries(decimals)) {
    if (typeof line[key] === 'number') line[key] = Number(line[key].toFixed(nb))
  }
  return line
}

/** Import the INSEE file when a new one is published, without the establishments in partial diffusion */
export const importPositions = async (context: Context, geoloc: Geoloc, sireneId: string) => {
  const { axios, log, tmpDir } = context
  await log.step('INSEE geolocation file')
  const { url, last_modified: lastModified } = (await axios.get(resourceUrl, { timeout: 60000 })).data.resource
  const { state } = geoloc
  if (state.url === url && state.nextStep === undefined) {
    await log.info(`no new file, the last one was published on ${lastModified}`)
    return
  }
  if (state.url !== url) Object.assign(state, { url, nextStep: 0 })
  await log.info(`file published on ${lastModified}: ${url}`)

  const file = path.join(tmpDir, 'geoloc.parquet')
  const download = await axios.get(url, { responseType: 'stream', maxRedirects: 5, timeout: 60000 })
  await pipeline(download.data, fs.createWriteStream(file))
  const buffer = await asyncBufferFromFile(file)
  const metadata = await parquetMetadataAsync(buffer)
  const columns = metadata.schema.slice(1).map(c => c.name)
  for (const key of ['siret', 'y_latitude', 'x_longitude']) {
    if (!columns.includes(key)) throw new Error(`column "${key}" is missing from the INSEE geolocation file`)
  }

  await log.info('reading of the establishments in partial diffusion')
  const masked = await sortedSirets(maskedPages(context, sireneId))
  // an empty list would publish every masked position
  if (!masked.length) throw new Error('no establishment in partial diffusion found in the Sirene dataset, the positions are not imported')
  await log.info(`${masked.length} establishments in partial diffusion`)

  const total = Number(metadata.num_rows)
  const nbExisting = (await axios.get(`api/v1/datasets/${geoloc.id}/lines`, { params: { size: 0 } })).data.total
  if (total < nbExisting * 0.9) throw new Error(`the INSEE geolocation file looks incomplete: ${total} lines, ${nbExisting} in the dataset`)

  const start = Date.now()
  const starts = [0]
  for (const group of metadata.row_groups) starts.push(starts[starts.length - 1] + Number(group.num_rows))
  const nbGroups = metadata.row_groups.length
  const nbSteps = nbGroups + 10
  const readGroup = (group: number, columns?: string[]) => parquetReadObjects({ file: buffer, metadata, compressors, columns, rowStart: starts[group], rowEnd: starts[group + 1] })
  state.changedFrom ??= new Date(start).toISOString()
  let nbMasked = 0
  let nbModified = 0
  let nbMissing = 0

  const importGroup = async (group: number) => {
    const toDelete: string[] = []
    const toSend: Record<string, any>[] = []
    for (const line of await readGroup(group)) {
      if (geoloc.masked.has(line.siret) || includes(masked, line.siret)) toDelete.push(line.siret)
      else toSend.push(roundLine(line))
    }
    for (const chunk of chunks(toDelete, geolocOptions.smallBulk)) await sendBulk(context, geoloc.id, 'delete', chunk)
    nbMasked += toDelete.length
    for (const chunk of chunks(toSend, geolocOptions.importBulk)) {
      const body = stringify(chunk, { columns, header: true })
      const res = (await withRetry(() => axios.post(`api/v1/datasets/${geoloc.id}/_bulk_lines`, body, { params: { async: true }, headers: { 'content-type': 'text/csv' } }), log)).data
      checkBulk(res, 'import of the positions')
      nbModified += res.nbOk - (res.nbNotModified ?? 0)
    }
  }

  // one leading digit at a time, to hold only a part of the sirets in memory
  const removeMissing = async (digit: string) => {
    const inFile = await sortedSirets((async function * () {
      for (let group = 0; group < nbGroups; group++) yield (await readGroup(group, ['siret'])).filter(l => l.siret.startsWith(digit))
    })())
    const missing: string[] = []
    for await (const page of linesPages(axios, geoloc.id, { select: 'siret', size: 10000, siret_starts: digit })) {
      for (const { siret } of page.results) if (!includes(inFile, siret)) missing.push(siret)
    }
    for (const chunk of chunks(missing, geolocOptions.smallBulk)) {
      if (isStopped()) return false
      await deletePositions(context, geoloc, chunk)
      if (geoloc.extensionKey) await refreshLines(context, geoloc, sireneId, chunk)
      nbMissing += chunk.length
    }
    return true
  }

  const save = async (nextStep?: number) => {
    Object.assign(state, { nextStep, changedTo: new Date().toISOString() })
    if (nextStep === undefined) delete state.nextStep
    await saveState(context, geoloc)
  }
  const importTask = 'import of the positions'
  const missingTask = 'removal of the positions missing from the INSEE file'
  await log.task(importTask)
  for (let step = state.nextStep ?? 0; step < nbSteps; step++) {
    let done = !isStopped() && Date.now() - start < geolocOptions.importMaxMs
    if (done && step < nbGroups) {
      await importGroup(step)
      await log.progress(importTask, starts[step + 1], total)
    } else if (done) {
      if (step === nbGroups) await log.task(missingTask)
      done = await removeMissing(String(step - nbGroups))
      if (done) await log.progress(missingTask, step - nbGroups + 1, 10)
    }
    if (!done) {
      await save(step)
      await log.warning(`import interrupted, it will go on at the next run (step ${step} / ${nbSteps})`)
      return
    }
    if ((step + 1) % geolocOptions.saveEveryGroups === 0 || step + 1 === nbGroups) await save(step + 1)
  }
  await save()
  await log.info(`${nbModified} positions created or modified, ${nbMasked} left out (partial diffusion), ${nbMissing} removed (missing from the file)`)
}

/** Update, in the Sirene dataset, only the establishments whose position was changed by an import */
export const propagatePositions = async (context: Context, geoloc: Geoloc, sireneId: string) => {
  const { axios, log } = context
  const { state, extensionKey } = geoloc
  if (!extensionKey || !state.changedFrom || !state.changedTo) return
  await log.step('Update of the positions in the Sirene dataset')
  // the imported lines are indexed asynchronously by data-fair
  if (!geoloc.finalizedAt || geoloc.finalizedAt < state.changedTo) {
    await log.info('data-fair is still indexing the imported positions, they will be passed on at the next run')
    return
  }
  const latKey = `${extensionKey}.y_latitude`
  const lonKey = `${extensionKey}.x_longitude`
  const params = { select: 'siret,y_latitude,x_longitude', size: 10000, _updatedAt_gte: state.changedFrom, _updatedAt_lte: state.changedTo }
  const total = (await axios.get(`api/v1/datasets/${geoloc.id}/lines`, { params: { ...params, size: 0 } })).data.total
  if (total > geolocOptions.maxPropagated) {
    await log.warning(`${total} positions changed, too many to update one by one: run a full update of the geolocation extension on the Sirene dataset`)
  } else {
    const task = 'comparison of the positions'
    await log.task(task)
    let nbDone = 0
    let nbRefreshed = 0
    const moved = (a: unknown, b: unknown) => typeof a !== 'number' || typeof b !== 'number' || Math.abs(a - b) > 0.00001
    for await (const page of linesPages(axios, geoloc.id, params)) {
      const toRefresh: string[] = []
      for (const chunk of chunks(page.results, 200)) {
        if (isStopped()) return
        const current = (await axios.get(`api/v1/datasets/${sireneId}/lines`, { params: { select: `siret,${latKey},${lonKey}`, size: chunk.length, siret_in: chunk.map(l => l.siret).join(',') } })).data.results
        const positions = new Map<string, Record<string, any>>(current.map((l: any) => [l.siret, l]))
        for (const line of chunk) {
          const position = positions.get(line.siret)
          if (position && (moved(position[latKey], line.y_latitude) || moved(position[lonKey], line.x_longitude))) toRefresh.push(line.siret)
        }
      }
      for (const chunk of chunks(toRefresh, geolocOptions.smallBulk)) {
        if (isStopped()) return
        await refreshLines(context, geoloc, sireneId, chunk)
      }
      nbDone += page.results.length
      nbRefreshed += toRefresh.length
      await log.progress(task, nbDone, total)
    }
    await log.info(`${nbRefreshed} establishments updated out of ${total} changed positions`)
  }
  delete state.changedFrom
  delete state.changedTo
  await saveState(context, geoloc)
}
