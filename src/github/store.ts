import type { CacheKind, CacheStore } from './types.ts'

const KINDS: readonly CacheKind[] = ['tree', 'blob', 'path', 'range', 'meta', 'renames', 'pull']
// Version 2 added 'renames'. An upgrade makes the object stores that are missing.
const DATABASE_VERSION = 2

function copy(value: unknown): unknown {
  try {
    return structuredClone(value)
  } catch {
    return undefined
  }
}

/// A `CacheStore` held in memory. Values are copied in and out as IndexedDB
/// copies them, so a caller cannot change what is stored. A value that cannot
/// be copied is dropped.
export function createMemoryStore(): CacheStore {
  const shelves = new Map<CacheKind, Map<string, unknown>>()
  return {
    getMany(kind, keys) {
      const shelf = shelves.get(kind)
      return Promise.resolve(keys.map((key) => copy(shelf?.get(key))))
    },
    putMany(kind, entries) {
      let shelf = shelves.get(kind)
      if (!shelf) shelves.set(kind, (shelf = new Map()))
      for (const [key, value] of entries) {
        const stored = copy(value)
        if (stored !== undefined) shelf.set(key, stored)
      }
      return Promise.resolve()
    },
    clear() {
      shelves.clear()
      return Promise.resolve()
    },
  }
}

// Some browsers leave `indexedDB.open` without any event. The store then
// goes on in memory, so that no request waits for a cache that never answers.
const OPEN_TIMEOUT_MS = 3000

function open(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    let given = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const give = (database: IDBDatabase | null) => {
      given = true
      clearTimeout(timer)
      resolve(database)
    }
    try {
      if (typeof indexedDB === 'undefined') return give(null)
      const request = indexedDB.open(name, DATABASE_VERSION)
      timer = setTimeout(() => give(null), OPEN_TIMEOUT_MS)
      request.onupgradeneeded = () => {
        for (const kind of KINDS) {
          if (!request.result.objectStoreNames.contains(kind)) request.result.createObjectStore(kind)
        }
      }
      request.onsuccess = () => {
        // A connection that arrives after the store gave up on it would block other tabs.
        if (given) request.result.close()
        else give(request.result)
      }
      request.onerror = () => give(null)
      request.onblocked = () => give(null)
    } catch {
      give(null)
    }
  })
}

function read(database: IDBDatabase, kind: CacheKind, keys: readonly string[]): Promise<readonly unknown[]> {
  return new Promise((resolve) => {
    const miss = () => resolve(keys.map(() => undefined))
    try {
      const transaction = database.transaction(kind, 'readonly')
      const shelf = transaction.objectStore(kind)
      const values: unknown[] = keys.map(() => undefined)
      keys.forEach((key, index) => {
        const request = shelf.get(key)
        request.onsuccess = () => {
          values[index] = request.result
        }
      })
      transaction.oncomplete = () => resolve(values)
      transaction.onabort = miss
      transaction.onerror = miss
    } catch {
      miss()
    }
  })
}

function write(
  database: IDBDatabase,
  kinds: readonly CacheKind[],
  change: (transaction: IDBTransaction) => void,
): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve()
    try {
      const transaction = database.transaction([...kinds], 'readwrite')
      transaction.oncomplete = done
      transaction.onabort = done
      transaction.onerror = done
      change(transaction)
    } catch {
      done()
    }
  })
}

/// Deletes a database that this page does not hold open. It waits for the
/// tabs that do to close it, and no longer than an open is waited for.
function remove(name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve()
      const timer = setTimeout(resolve, OPEN_TIMEOUT_MS)
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = done
      request.onerror = done
    } catch {
      resolve()
    }
  })
}

/// The Cache API store of the app before it compared trees: diffs keyed by
/// compare URL. Nothing reads it now, and it may hold private code.
const OLD_DIFF_CACHE = 'sherlook-diff-v1'

function deleteOldDiffCache(): void {
  try {
    if (typeof caches !== 'undefined') caches.delete(OLD_DIFF_CACHE).catch(() => {})
  } catch {
    // Where the browser refuses storage, reading `caches` throws and nothing was stored.
  }
}

/// A `CacheStore` over IndexedDB, one object store per kind. The database is
/// opened on first use. If it cannot be opened, values are kept in memory for
/// the life of the page, and `clear` deletes the database itself. Once it is open, a read that fails is a miss and a
/// write that fails is dropped; no method rejects. Making the store deletes
/// the old app's diff cache.
export function createIdbStore(databaseName = 'sherlook'): CacheStore {
  deleteOldDiffCache()
  const memory = createMemoryStore()
  let opening: Promise<IDBDatabase | null> | null = null

  function database(): Promise<IDBDatabase | null> {
    opening ??= open(databaseName).then((opened) => {
      if (opened) {
        // Another tab wants to upgrade or delete the database: let it, and open again on the next use.
        opened.onversionchange = () => {
          opened.close()
          opening = null
        }
      }
      return opened
    })
    return opening
  }

  return {
    async getMany(kind, keys) {
      const opened = await database()
      if (!opened) return memory.getMany(kind, keys)
      return keys.length === 0 ? [] : read(opened, kind, keys)
    },
    async putMany(kind, entries) {
      const opened = await database()
      if (!opened) return memory.putMany(kind, entries)
      if (entries.length === 0) return
      await write(opened, [kind], (transaction) => {
        const shelf = transaction.objectStore(kind)
        for (const [key, value] of entries) shelf.put(value, key)
      })
    },
    async clear() {
      await memory.clear()
      const opened = await database()
      // A database that would not open may still hold what earlier visits stored.
      if (!opened) return remove(databaseName)
      await write(opened, KINDS, (transaction) => {
        for (const kind of KINDS) transaction.objectStore(kind).clear()
      })
    },
  }
}
