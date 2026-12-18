// One-shot cleaning of the "[ND]" values already in the dataset, run by hand.
//
// The processing now empties the values masked by the INSEE ("[ND]", partial diffusion) before
// sending them, but the lines loaded before keep them until the INSEE updates the establishment.
// This script patches only the lines that still hold a "[ND]" value, so the rest of the dataset is
// neither rewritten nor indexed again.
//
// Usage:
//   node scripts/clean-nd.ts --dry-run
//   DATA_FAIR_API_KEY=... MAX_LINES=10 node scripts/clean-nd.ts
//   DATA_FAIR_API_KEY=... node scripts/clean-nd.ts
//
// --dry-run sends nothing: it counts the lines to clean, column by column.
// Run it after the release of the processing that empties the values, otherwise the daily run
// brings "[ND]" back on the establishments it updates (running the script again cleans them).
// The cleaned lines leave the query, so the script can be stopped and run again at any time.
// Optional:
//   MAX_LINES      stop after this number of cleaned lines (default: no limit)
//   BULK_SIZE      lines per bulk (default 1000, data-fair indexes in the request only the bulks
//                  under 2000 lines and 200 kB)
//   DATA_FAIR_URL  default https://opendata.koumoul.com/data-fair
//   DATASET_ID     default sirene

import datasetBase from '../lib/dataset-base.ts'

const dryRun = process.argv.includes('--dry-run')
const { DATA_FAIR_API_KEY } = process.env
const maxLines = Number(process.env.MAX_LINES || Infinity)
const bulkSize = Number(process.env.BULK_SIZE || 1000)
const dataFairUrl = (process.env.DATA_FAIR_URL || 'https://opendata.koumoul.com/data-fair').replace(/\/$/, '')
const datasetId = process.env.DATASET_ID || 'sirene'
const ND = '[ND]'

const fail = (message: string): never => { console.error(message); process.exit(1) }
if (!dryRun && !DATA_FAIR_API_KEY) fail('missing DATA_FAIR_API_KEY (or use --dry-run)')
if (!(maxLines > 0)) fail('MAX_LINES must be a positive number')
if (!(bulkSize > 0 && bulkSize < 2000)) fail('BULK_SIZE must be between 1 and 1999')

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
const ndQuery = (keys: string[]) => keys.map(key => `${key}:"${ND}"`).join(' OR ')

const lines = async (params: Record<string, string>) => {
  const url = new URL(`${dataFairUrl}/api/v1/datasets/${datasetId}/lines`)
  url.search = new URLSearchParams(params).toString()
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

  const sent = new Set<string>()
  let nbCleaned = 0
  let nbErrors = 0
  const started = Date.now()
  while (nbCleaned < maxLines) {
    const size = Math.min(bulkSize, maxLines - nbCleaned)
    // always the first page: the cleaned lines are indexed in the request and leave the query
    const { results } = await lines({ qs, size: String(size), select: ['siret', ...columns].join(',') })
    if (!results.length) break
    const again = results.filter(line => sent.has(line.siret))
    if (again.length) fail(`${again.length} lines still hold "${ND}" after being cleaned, e.g. siret ${again[0].siret}`)

    const body = results.map(line => {
      const patch: Record<string, unknown> = { _action: 'patch', siret: line.siret }
      for (const key of columns) if (line[key] === ND) patch[key] = null
      sent.add(line.siret)
      return JSON.stringify(patch)
    }).join('\n') + '\n'
    const res = await request(`${dataFairUrl}/api/v1/datasets/${datasetId}/_bulk_lines`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
      body
    })
    const bulkRes = await res.json().catch(() => null)
    if (!res.ok && !bulkRes?.nbErrors) throw new Error(`data-fair ${res.status} : ${JSON.stringify(bulkRes)}`)
    if (bulkRes.nbOk && !bulkRes.indexedAt) fail('data-fair deferred the bulk: the cleaned lines would be read again, lower BULK_SIZE')
    nbErrors += bulkRes.nbErrors || 0
    for (const error of (bulkRes.errors || []).slice(0, 10)) console.error(`siret ${results[error.line]?.siret}: ${JSON.stringify(error.error ?? error)}`)
    if (bulkRes.nbErrors) fail(`data-fair rejected ${bulkRes.nbErrors} lines, stop`)

    nbCleaned += results.length
    const perLine = (Date.now() - started) / nbCleaned
    const remaining = Math.min(total, maxLines) - nbCleaned
    console.log(`${nbCleaned} / ${Math.min(total, maxLines)} cleaned, about ${Math.round(remaining * perLine / 60000)} min left`)
  }
  console.log(`\n${nbCleaned} lines cleaned, ${nbErrors} in error`)
}

main().catch(err => { console.error(err); process.exit(1) })
