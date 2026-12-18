import type { ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'

let shouldBeStopped = false
export const setShouldBeStopped = (v: boolean) => { shouldBeStopped = v }
export const isStopped = () => shouldBeStopped

type Log = ProcessingContext<ProcessingConfig>['log']

/**
 * The axios of the worker does not retry POST requests: retry the bulks rejected with a 429, a 5xx or a
 * network error. The lines have a primary key, sending them twice is harmless.
 * `fn` is a thunk so the request is rebuilt on each attempt.
 */
export const withRetry = async <T>(fn: () => Promise<T>, log: Log, retries = 3, delayMs = 10000): Promise<T> => {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err: any) {
      const status = err?.status ?? err?.response?.status
      if (!(status === 429 || status >= 500 || (!status && err?.code)) || attempt >= retries) throw err
      attempt++
      await log.warning(`data-fair answered ${status ?? err.code}, pause of ${delayMs / 1000}s before retrying (${attempt}/${retries})`)
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}
