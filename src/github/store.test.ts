import { afterEach, describe, expect, test, vi } from 'vitest'
import { createCache } from './cache.ts'
import type { Shelf } from './cache.ts'
import { createIdbStore, createMemoryStore } from './store.ts'
import { brokenStore } from './test-support.ts'
import type { CacheKind, CacheStore } from './types.ts'

const KINDS: readonly CacheKind[] = ['tree', 'blob', 'path', 'range', 'meta', 'renames', 'pull']

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// A small IndexedDB, enough for the adapter: versioned open, object stores,
// transactions that complete on a later turn, and faults to inject.

interface Faults {
  /// 'silent': the request never fires an event.
  open?: 'error' | 'blocked' | 'throws' | 'silent'
  transaction?: 'throws' | 'aborts'
  get?: 'fails'
  /// 'silent': the request never fires an event. 'throws': the call itself does.
  deleteDatabase?: 'silent' | 'throws'
}

function fakeIndexedDb(faults: Faults = {}) {
  const databases = new Map<string, Map<string, Map<string, unknown>>>()
  const versions = new Map<string, number>()
  const connections: { onversionchange: (() => void) | null }[] = []
  const later = (run: () => void) => void Promise.resolve().then(run)
  let opened = 0

  function connection(stores: Map<string, Map<string, unknown>>) {
    let closed = false
    return {
      onversionchange: null as (() => void) | null,
      objectStoreNames: { contains: (name: string) => stores.has(name) },
      createObjectStore: (name: string) => void stores.set(name, new Map()),
      close: () => {
        closed = true
      },
      transaction(names: string | string[], mode: string) {
        if (closed || faults.transaction === 'throws') throw new DOMException('closed', 'InvalidStateError')
        const pending: (() => void)[] = []
        const writes: (() => void)[] = []
        const transaction = {
          oncomplete: null as (() => void) | null,
          onabort: null as (() => void) | null,
          onerror: null as (() => void) | null,
          objectStore(name: string) {
            if (![names].flat().includes(name)) throw new DOMException('not in scope', 'NotFoundError')
            const store = stores.get(name)!
            return {
              get(key: string) {
                const request = { result: undefined as unknown, onsuccess: null as (() => void) | null }
                pending.push(() => {
                  if (faults.get === 'fails') throw new Error('read failed')
                  request.result = structuredClone(store.get(key))
                  request.onsuccess?.()
                })
                return request
              },
              put(value: unknown, key: string) {
                if (mode !== 'readwrite') throw new DOMException('read only', 'ReadOnlyError')
                const copy = structuredClone(value)
                writes.push(() => store.set(key, copy))
                return {}
              },
              clear() {
                writes.push(() => store.clear())
                return {}
              },
            }
          },
        }
        later(() => {
          try {
            if (faults.transaction === 'aborts') throw new Error('quota')
            for (const run of pending) run()
            for (const write of writes) write()
            transaction.oncomplete?.()
          } catch {
            transaction.onabort?.()
          }
        })
        return transaction
      },
    }
  }

  const indexedDB = {
    open(name: string, version: number) {
      opened++
      if (faults.open === 'throws') throw new DOMException('denied', 'SecurityError')
      const request = {
        result: undefined as unknown,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      }
      later(() => {
        if (faults.open === 'silent') return
        if (faults.open === 'error') return request.onerror?.()
        if (faults.open === 'blocked') return request.onblocked?.()
        const older = (versions.get(name) ?? 0) < version
        if (!databases.has(name)) databases.set(name, new Map())
        versions.set(name, Math.max(versions.get(name) ?? 0, version))
        const made = connection(databases.get(name)!)
        connections.push(made)
        request.result = made
        if (older) request.onupgradeneeded?.()
        request.onsuccess?.()
      })
      return request
    },
    deleteDatabase(name: string) {
      if (faults.deleteDatabase === 'throws') throw new DOMException('denied', 'SecurityError')
      const request = { onsuccess: null as (() => void) | null, onerror: null as (() => void) | null }
      later(() => {
        if (faults.deleteDatabase === 'silent') return
        databases.delete(name)
        request.onsuccess?.()
      })
      return request
    },
  }
  /// A database as an earlier version of the app left it: these object stores, at version 1.
  const leave = (name: string, stores: readonly string[]) => {
    databases.set(name, new Map(stores.map((store) => [store, new Map([['key', `old ${store}`]])])))
    versions.set(name, 1)
  }
  return { indexedDB, databases, connections, faults, opens: () => opened, leave }
}

// ---------------------------------------------------------------------------

/// What every `CacheStore` must do, whatever it keeps its values in.
function behavesAsAStore(make: () => CacheStore) {
  test('a value read back equals the value written, under its kind and key alone; a key never written is undefined', async () => {
    const store = make()
    const listing = { oid: 'a'.repeat(40), entries: [{ name: 'f.txt', mode: 33188 }], previous: new Map([['to', 'from']]) }
    await store.putMany('tree', [['k1', listing], ['k2', 'text'], ['k3', null]])
    await store.putMany('blob', [['k1', { text: 'other kind' }]])
    expect(await store.getMany('tree', ['k2', 'k1', 'missing', 'k3'])).toEqual(['text', listing, undefined, null])
    expect(await store.getMany('blob', ['k1', 'k2'])).toEqual([{ text: 'other kind' }, undefined])
    expect(await store.getMany('path', ['k1'])).toEqual([undefined])
    expect(await store.getMany('tree', [])).toEqual([])
    await store.putMany('tree', [])
  })

  test('values are copied in and out: changing what was written, or what was read, changes nothing in the store', async () => {
    const store = make()
    const written = { entries: ['a'] }
    await store.putMany('meta', [['key', written]])
    written.entries.push('changed after writing')
    const [read] = (await store.getMany('meta', ['key'])) as [{ entries: string[] }]
    expect(read).toEqual({ entries: ['a'] })
    read.entries.push('changed after reading')
    expect(await store.getMany('meta', ['key'])).toEqual([{ entries: ['a'] }])
  })

  test('a later write replaces an earlier one, and clear empties every kind', async () => {
    const store = make()
    for (const kind of KINDS) await store.putMany(kind, [['key', `first ${kind}`]])
    await store.putMany('range', [['key', 'second']])
    expect((await store.getMany('range', ['key']))[0]).toBe('second')
    await store.clear()
    for (const kind of KINDS) expect(await store.getMany(kind, ['key'])).toEqual([undefined])
  })
}

describe('the memory store', () => {
  behavesAsAStore(createMemoryStore)

  test('a value that cannot be copied is dropped and nothing rejects', async () => {
    const store = createMemoryStore()
    await store.putMany('blob', [['bad', { run: () => 1 }], ['good', 1]])
    expect(await store.getMany('blob', ['bad', 'good'])).toEqual([undefined, 1])
  })
})

describe('the IndexedDB store without IndexedDB (as in node, or where it is refused)', () => {
  behavesAsAStore(() => createIdbStore('test'))
})

describe('the IndexedDB store over a database', () => {
  behavesAsAStore(() => {
    vi.stubGlobal('indexedDB', fakeIndexedDb().indexedDB)
    return createIdbStore('test')
  })

  test('the database is opened on first use, once, with one object store per kind, and values outlive the store object', async () => {
    const fake = fakeIndexedDb()
    vi.stubGlobal('indexedDB', fake.indexedDB)
    const store = createIdbStore('sherlook-test')
    expect(fake.opens()).toBe(0)
    await store.putMany('blob', [['key', { text: 'kept' }]])
    await store.getMany('blob', ['key'])
    expect(fake.opens()).toBe(1)
    expect([...fake.databases.get('sherlook-test')!.keys()].sort()).toEqual([...KINDS].sort())
    expect(await createIdbStore('sherlook-test').getMany('blob', ['key'])).toEqual([{ text: 'kept' }])
    expect(await createIdbStore('another').getMany('blob', ['key'])).toEqual([undefined])
  })

  test('a database an earlier version left gains the object stores it lacks and keeps what it holds', async () => {
    const fake = fakeIndexedDb()
    fake.leave('sherlook-test', ['tree', 'blob', 'path', 'range', 'meta', 'pull'])
    vi.stubGlobal('indexedDB', fake.indexedDB)
    const store = createIdbStore('sherlook-test')
    await store.putMany('renames', [['key', { complete: true }]])
    expect(await store.getMany('renames', ['key'])).toEqual([{ complete: true }])
    expect(await store.getMany('meta', ['key'])).toEqual(['old meta'])
  })

  test('if the database cannot be opened (an error, a block, a throw) values are kept in memory for the life of the store', async () => {
    for (const open of ['error', 'blocked', 'throws'] as const) {
      const fake = fakeIndexedDb({ open })
      vi.stubGlobal('indexedDB', fake.indexedDB)
      const store = createIdbStore('test')
      await store.putMany('pull', [['key', { title: 'kept in memory' }]])
      expect(await store.getMany('pull', ['key'])).toEqual([{ title: 'kept in memory' }])
      await store.clear()
      expect(await store.getMany('pull', ['key'])).toEqual([undefined])
      expect(fake.opens()).toBe(1)
    }
  })

  test('if opening the database never answers, the store stops waiting and keeps values in memory', async () => {
    vi.useFakeTimers()
    try {
      vi.stubGlobal('indexedDB', fakeIndexedDb({ open: 'silent' }).indexedDB)
      const store = createIdbStore('test')
      const written = store.putMany('pull', [['key', { title: 'kept in memory' }]])
      await vi.advanceTimersByTimeAsync(10_000)
      await written
      expect(await store.getMany('pull', ['key'])).toEqual([{ title: 'kept in memory' }])
    } finally {
      vi.useRealTimers()
    }
  })

  test('clear deletes a database that would not open: what an earlier visit stored is gone on the next one; falsified by a private pull request read back after signing out', async () => {
    vi.useFakeTimers()
    try {
      for (const open of ['error', 'blocked', 'silent'] as const) {
        const fake = fakeIndexedDb()
        vi.stubGlobal('indexedDB', fake.indexedDB)
        await createIdbStore('test').putMany('pull', [['key', { title: 'private' }]])

        fake.faults.open = open
        const cleared = createIdbStore('test').clear()
        await vi.advanceTimersByTimeAsync(10_000)
        await cleared

        delete fake.faults.open
        expect(await createIdbStore('test').getMany('pull', ['key'])).toEqual([undefined])
      }
    } finally {
      vi.useRealTimers()
    }
  })

  test('a delete that never answers, or throws, is not waited for without end: clear still resolves', async () => {
    vi.useFakeTimers()
    try {
      for (const deleteDatabase of ['silent', 'throws'] as const) {
        vi.stubGlobal('indexedDB', fakeIndexedDb({ open: 'error', deleteDatabase }).indexedDB)
        let done = false
        const cleared = createIdbStore('test').clear().then(() => (done = true))
        await vi.advanceTimersByTimeAsync(10_000)
        expect(done).toBe(true)
        await cleared
      }
    } finally {
      vi.useRealTimers()
    }
  })

  test('once open, a read that fails is a miss and a write that fails is dropped; no method rejects, and what was stored before is still there after', async () => {
    for (const fault of [{ transaction: 'throws' }, { transaction: 'aborts' }, { get: 'fails' }] as const) {
      const fake = fakeIndexedDb()
      vi.stubGlobal('indexedDB', fake.indexedDB)
      const store = createIdbStore('test')
      await store.putMany('blob', [['key', 'stored before the fault']])
      expect(await store.getMany('blob', ['key'])).toEqual(['stored before the fault'])

      Object.assign(fake.faults, fault)
      expect(await store.getMany('blob', ['key'])).toEqual([undefined])
      await store.putMany('blob', [['other', 'written during the fault']])
      await store.clear()

      for (const name of Object.keys(fault)) delete fake.faults[name as keyof Faults]
      const expected = 'get' in fault ? [undefined, undefined] : ['stored before the fault', undefined]
      expect(await store.getMany('blob', ['key', 'other'])).toEqual(expected)
    }
  })

  test('a value that cannot be stored drops the write and nothing else', async () => {
    vi.stubGlobal('indexedDB', fakeIndexedDb().indexedDB)
    const store = createIdbStore('test')
    await store.putMany('blob', [['good', 1]])
    await store.putMany('blob', [['bad', { run: () => 1 }]])
    expect(await store.getMany('blob', ['good', 'bad'])).toEqual([1, undefined])
  })

  test('when another tab asks for the database, the connection is closed and the next use opens it again', async () => {
    const fake = fakeIndexedDb()
    vi.stubGlobal('indexedDB', fake.indexedDB)
    const store = createIdbStore('test')
    await store.putMany('blob', [['key', 'value']])
    fake.connections[0].onversionchange?.()
    expect(await store.getMany('blob', ['key'])).toEqual(['value'])
    expect(fake.opens()).toBe(2)
  })
})

describe("the old app's diff cache", () => {
  test('is deleted when the browser store is made; a Cache API that rejects or throws fails nothing', async () => {
    const deleted: string[] = []
    vi.stubGlobal('caches', {
      delete: (name: string) => {
        deleted.push(name)
        return Promise.resolve(true)
      },
    })
    createIdbStore()
    expect(deleted).toEqual(['sherlook-diff-v1'])

    vi.stubGlobal('caches', { delete: () => Promise.reject(new Error('refused')) })
    createIdbStore()
    vi.stubGlobal('caches', {
      delete: () => {
        throw new Error('refused')
      },
    })
    expect(() => createIdbStore()).not.toThrow()
    await new Promise((resume) => setTimeout(resume, 0))
  })
})

describe('the cache the client reads through', () => {
  const texts: Shelf<string> = {
    kind: 'blob',
    encode: (value) => ({ text: value }),
    decode: (stored) => {
      const text = (stored as { text?: unknown }).text
      if (typeof text !== 'string') throw new Error('not of the stored shape')
      return text
    },
  }

  test('reads and writes go through the shelf: what is written is what is read', async () => {
    const store = createMemoryStore()
    const cache = createCache(store)
    cache.write(texts, [['a', 'one'], ['b', 'two']])
    expect(await cache.read(texts, ['b', 'missing', 'a'])).toEqual(['two', undefined, 'one'])
    expect(await store.getMany('blob', ['a'])).toEqual([{ text: 'one' }])
    await cache.clear()
    expect(await cache.read(texts, ['a'])).toEqual([undefined])
  })

  test('a stored value of another shape is a miss, whether decoding throws or returns undefined', async () => {
    const store = createMemoryStore()
    await store.putMany('blob', [['a', { text: 7 }], ['b', 'bare'], ['c', null], ['d', { text: 'good' }]])
    expect(await createCache(store).read(texts, ['a', 'b', 'c', 'd'])).toEqual([undefined, undefined, undefined, 'good'])
    const lenient: Shelf<string> = { ...texts, decode: () => undefined }
    expect(await createCache(store).read(lenient, ['d'])).toEqual([undefined])
  })

  test('a store that rejects, throws, or answers with the wrong number of values never fails a read, a write or a clear', async () => {
    const stores: CacheStore[] = [
      brokenStore(),
      { getMany: () => { throw new Error('sync') }, putMany: () => Promise.reject(new Error('async')), clear: () => { throw new Error('sync') } },
      { getMany: () => Promise.resolve(['only one']), putMany: () => Promise.resolve(), clear: () => Promise.resolve() },
      { getMany: () => Promise.resolve('not a list' as unknown as unknown[]), putMany: () => Promise.resolve(), clear: () => Promise.resolve() },
    ]
    for (const store of stores) {
      const cache = createCache(store)
      expect(await cache.read(texts, ['a', 'b'])).toEqual([undefined, undefined])
      expect(() => cache.write(texts, [['a', 'one']])).not.toThrow()
      await expect(cache.clear()).resolves.toBeUndefined()
    }
    // A rejected write must not surface as an unhandled rejection: give it a turn to do so.
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  test('a request’s write is dropped once the cache was cleared or the token is not the one it began with; falsified by an answer stored for a user who signed out', async () => {
    const store = createMemoryStore()
    let token: string | null = 'first'
    const cache = createCache(store, () => token)

    const kept = cache.begin()
    kept.write(texts, [['a', 'one']])
    expect(await cache.read(texts, ['a'])).toEqual(['one'])

    const late = cache.begin()
    await cache.clear()
    late.write(texts, [['b', 'after the clear']])
    cache.begin().write(texts, [['c', 'a request begun after it']])
    expect(await cache.read(texts, ['b', 'c'])).toEqual([undefined, 'a request begun after it'])

    const stale = cache.begin()
    for (const next of [null, 'second']) {
      token = next
      stale.write(texts, [['d', 'for the first token']])
      expect(await late.read(texts, ['d'])).toEqual([undefined])
    }
    token = 'first'
    stale.write(texts, [['d', 'for the first token']])
    expect(await cache.read(texts, ['d'])).toEqual(['for the first token'])
  })

  test('a write is not waited for: the client goes on while the store is still busy', async () => {
    let finish: () => void = () => {}
    const slow: CacheStore = {
      getMany: (_kind, keys) => Promise.resolve(keys.map(() => undefined)),
      putMany: () => new Promise<void>((resolve) => (finish = resolve)),
      clear: () => Promise.resolve(),
    }
    const cache = createCache(slow)
    cache.write(texts, [['a', 'one']])
    expect(await cache.read(texts, ['a'])).toEqual([undefined])
    finish()
  })
})
