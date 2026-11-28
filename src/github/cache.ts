import type { CacheKind, CacheStore } from './types.ts'

/// How values of one cache kind are stored and read back. `decode` returns
/// the value, or throws or returns undefined for anything that is not of the
/// shape `encode` produces; either way the entry counts as a miss.
export interface Shelf<T> {
  readonly kind: CacheKind
  encode(value: T): unknown
  decode(stored: unknown): T | undefined
}

/// The store as one request, or one source, uses it. Nothing here can fail a
/// request: a read that goes wrong in any way is a miss, and a write is not
/// waited for.
export interface RequestCache {
  /// `result[i]` is the value under `keys[i]`, or undefined.
  read<T>(shelf: Shelf<T>, keys: readonly string[]): Promise<(T | undefined)[]>
  write<T>(shelf: Shelf<T>, entries: readonly (readonly [key: string, value: T])[]): void
}

/// The store as the client uses it.
export interface Cache extends RequestCache {
  /// The cache for a request or a source that starts now. What it writes is
  /// dropped once the cache has been cleared, or once the token is not the
  /// one it started with: an answer fetched for a user must not be stored
  /// after that user signed out, in this tab or in another, however late it
  /// arrives.
  begin(): RequestCache
  clear(): Promise<void>
}

/// Wraps a store so that it cannot fail the client, even one that rejects or
/// throws against its contract. `token` is the client's token as it is now.
export function createCache(store: CacheStore, token: () => string | null = () => null): Cache {
  let cleared = 0
  const owner = (): string | null | undefined => {
    try {
      return token()
    } catch {
      return undefined
    }
  }

  const cache: Cache = {
    async read<T>(shelf: Shelf<T>, keys: readonly string[]) {
      const misses = (): (T | undefined)[] => keys.map(() => undefined)
      if (keys.length === 0) return []
      let stored: readonly unknown[]
      try {
        stored = await store.getMany(shelf.kind, keys)
      } catch {
        return misses()
      }
      if (!Array.isArray(stored) || stored.length !== keys.length) return misses()
      return stored.map((value) => {
        if (value === undefined) return undefined
        try {
          return shelf.decode(value)
        } catch {
          return undefined
        }
      })
    },

    write(shelf, entries) {
      if (entries.length === 0) return
      try {
        const encoded = entries.map(([key, value]) => [key, shelf.encode(value)] as const)
        Promise.resolve(store.putMany(shelf.kind, encoded)).catch(() => {})
      } catch {
        // A store that throws loses the entry and nothing else.
      }
    },

    begin() {
      const startedAt = cleared
      const startedBy = owner()
      return {
        read: cache.read,
        write(shelf, entries) {
          if (startedAt === cleared && startedBy !== undefined && startedBy === owner()) cache.write(shelf, entries)
        },
      }
    },

    async clear() {
      cleared++
      try {
        await store.clear()
      } catch {
        // Nothing to report: the next read decides what is there.
      }
    },
  }
  return cache
}
