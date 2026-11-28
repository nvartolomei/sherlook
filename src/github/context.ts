import type { RequestCache } from './cache.ts'
import type { Transport } from './request.ts'
import type { Ids } from './shape.ts'
import type { EpochMs } from './types.ts'

/// What every request and every source of the client is given: the one way
/// out to the network, its way into the cache, the id validators and the clock.
export interface Context {
  readonly transport: Transport
  readonly cache: RequestCache
  readonly ids: Ids
  readonly now: () => EpochMs
}

/// `items` in pieces of at most `size`, in order.
export function chunks<T>(items: readonly T[], size: number): T[][] {
  const pieces: T[][] = []
  for (let start = 0; start < items.length; start += size) pieces.push(items.slice(start, start + size))
  return pieces
}

/// `run(item)` for every item, at most `limit` at a time, with the results in
/// the order of the items. Rejects with the first failure, and starts nothing
/// after one.
export async function pooled<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        results[index] = await run(items[index])
      } catch (error) {
        failed = true
        throw error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
