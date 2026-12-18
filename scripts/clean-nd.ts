// One-shot cleaning of the "[ND]" values already in the dataset, run by hand.
//
// The processing now empties the values masked by the INSEE ("[ND]", partial diffusion) before
// sending them, but the lines loaded before keep them until the INSEE updates the establishment.
// This script patches only the lines that still hold a "[ND]" value, so the rest of the dataset is
// neither rewritten nor indexed again. It does not wait for the indexing: check the count with --dry-run.
//
// Usage:
//   node scripts/clean-nd.ts --dry-run
//   DATA_FAIR_API_KEY=... MAX_LINES=10 node scripts/clean-nd.ts
//   DATA_FAIR_API_KEY=... node scripts/clean-nd.ts
//
// --dry-run sends nothing: it counts the lines to clean, column by column.
// Run it after the release of the processing that empties the values, otherwise the daily run
// brings "[ND]" back on the establishments it updates (running the script again cleans them).
// The script can be stopped and run again at any time: the lines not indexed yet are sent again, harmlessly.
// Before each bulk is sent, the siret and the columns it empties are appended to BACKUP_FILE (one gzip
// member per bulk, read with zcat): putting "[ND]" back in these columns restores the dataset.
// Optional:
//   MAX_LINES      stop after this number of cleaned lines (default: no limit)
//   BULK_SIZE      lines per bulk (default 2500), sent with async=true: data-fair indexes them later
//   CONCURRENCY    bulks sent at the same time (default 1: data-fair can give the same _i to the lines
//                  of parallel bulks and rejects them)
//   DATA_FAIR_URL  default https://opendata.koumoul.com/data-fair
//   DATASET_ID     default sirene
//   BACKUP_FILE    default clean-nd-<DATASET_ID>.ndjson.gz, in the current directory

import { appendFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import datasetBase from '../lib/dataset-base.ts'

const dryRun = process.argv.includes('--dry-run')
const { DATA_FAIR_API_KEY } = process.env
const maxLines = Number(process.env.MAX_LINES || Infinity)
const bulkSize = Number(process.env.BULK_SIZE || 2500)
const concurrency = Number(process.env.CONCURRENCY || 1)
const dataFairUrl = (process.env.DATA_FAIR_URL || 'https://opendata.koumoul.com/data-fair').replace(/\/$/, '')
const datasetId = process.env.DATASET_ID || 'sirene'
const backupFile = process.env.BACKUP_FILE || `clean-nd-${datasetId}.ndjson.gz`
const ND = '[ND]'

const fail = (message: string): never => { console.error(message); process.exit(1) }
if (!dryRun && !DATA_FAIR_API_KEY) fail('missing DATA_FAIR_API_KEY (or use --dry-run)')
if (!(maxLines > 0)) fail('MAX_LINES must be a positive number')
if (!(bulkSize > 0 && bulkSize <= 10000)) fail('BULK_SIZE must be between 1 and 10000')
if (!(concurrency >= 1 && concurrency <= 10)) fail('CONCURRENCY must be between 1 and 10')

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const headers: Record<string, string> = DATA_FAIR_API_KEY ? { 'x-apiKey': DATA_FAIR_API_KEY } : {}

const request = async (url: string | URL, options: RequestInit = {}): Promise<Response> => {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { ...options, headers: { ...headers, ...options.headers } })
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await sleep(10000 * (attempt + 1))
      continue
    }
    return res
  }
}

// the date columns cannot hold "[ND]" and reject it in a query
const columns = datasetBase.schema.filter(p => p.type === 'string' && !('format' in p)).map(p => p.key)
const dateColumns = datasetBase.schema.filter(p => 'format' in p && p.format === 'date-time').map(p => p.key)
const ndQuery = (keys: string[]) => keys.map(key => `${key}:"${ND}"`).join(' OR ')

const lines = async (params: Record<string, string>) => {
  const url = new URL(`${dataFairUrl}/api/v1/datasets/${datasetId}/lines`)
  // the public reads are cached for 5 minutes, the cleaned lines would come back
  url.search = new URLSearchParams({ ...params, t: String(Date.now()) }).toString()
  const res = await request(url)
  if (!res.ok) throw new Error(`data-fair ${res.status} : ${await res.text()}`)
  return res.json() as Promise<{ total: number, results: Record<string, any>[] }>
}

const main = async () => {
  const qs = ndQuery(columns)
  const { total } = await lines({ qs, size: '0' })
  console.log(`${dryRun ? '[dry-run] ' : ''}${total} lines with a "${ND}" value in ${dataFairUrl} / ${datasetId}`)

  if (dryRun) {
    for (const key of columns) {
      const count = (await lines({ qs: ndQuery([key]), size: '0' })).total
      if (count) console.log(`  ${key}: ${count}`)
    }
    return
  }

  let nbCleaned = 0
  const started = Date.now()
  const sending = new Set<Promise<void>>()
  const send = async (patches: string[]) => {
    const res = await request(`${dataFairUrl}/api/v1/datasets/${datasetId}/_bulk_lines?async=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
      body: patches.join('\n') + '\n'
    })
    const bulkRes = await res.json().catch(() => null)
    if (!res.ok && !bulkRes?.nbErrors) fail(`data-fair ${res.status} : ${JSON.stringify(bulkRes)}`)
    for (const error of (bulkRes.errors || []).slice(0, 10)) console.error(`siret ${JSON.parse(patches[error.line] ?? '{}').siret}: ${JSON.stringify(error.error ?? error)}`)
    if (bulkRes.nbErrors) fail(`data-fair rejected ${bulkRes.nbErrors} lines, stop`)
  }

  // sorted by siret, the next links resume after the last line read even when the cleaned lines leave the query
  let next: string | undefined = `${dataFairUrl}/api/v1/datasets/${datasetId}/lines?${new URLSearchParams({ qs, sort: 'siret', size: '10000', select: ['siret', ...columns, ...dateColumns].join(',') })}`
  while (next && nbCleaned < maxLines) {
    const res = await request(next)
    if (!res.ok) throw new Error(`data-fair ${res.status} : ${await res.text()}`)
    const page = await res.json() as { results: Record<string, any>[], next?: string }
    next = page.next
    const results = page.results.slice(0, maxLines - nbCleaned)
    if (!results.length) break

    const backup: string[] = []
    const patches = results.map(line => {
      const patch: Record<string, unknown> = { _action: 'patch', siret: line.siret }
      for (const key of columns) if (line[key] === ND) patch[key] = null
      backup.push(JSON.stringify({ siret: line.siret, nd: Object.keys(patch).slice(2) }))
      // the lines loaded in 2024 hold dates without offset, data-fair rejects any patch of them unless the date is sent again
      for (const key of dateColumns) if (typeof line[key] === 'string' && !/(Z|[+-]\d\d:\d\d)$/.test(line[key])) patch[key] = line[key]
      return JSON.stringify(patch)
    })
    appendFileSync(backupFile, gzipSync(backup.join('\n') + '\n'))
    for (let i = 0; i < patches.length; i += bulkSize) {
      while (sending.size >= concurrency) await Promise.race(sending)
      const promise = send(patches.slice(i, i + bulkSize)).finally(() => sending.delete(promise))
      sending.add(promise)
    }

    nbCleaned += results.length
    const perLine = (Date.now() - started) / nbCleaned
    const remaining = Math.min(total, maxLines) - nbCleaned
    console.log(`${nbCleaned} / ${Math.min(total, maxLines)} sent, about ${Math.round(remaining * perLine / 60000)} min left`)
  }
  await Promise.all(sending)
  console.log(`\n${nbCleaned} lines sent, backup in ${backupFile}, data-fair indexes them in the background`)
}

main().catch(err => { console.error(err); process.exit(1) })
