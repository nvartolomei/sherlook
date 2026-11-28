import type { BlobAnswer, CommitSha, Entry, ObjectId, TreeAnswer, UnknownWhy } from '../core/types.ts'
import type { CommitMeta, Files, FileSpec, MemoryRepo, MemorySources, StoredCommit } from './types.ts'

const MODE_FILE = 0o100644
const MODE_TREE = 0o040000
const MODE_SUBMODULE = 0o160000
/// GitHub reads a blob as binary when its first 8,000 bytes hold a NUL.
const BINARY_PROBE_BYTES = 8000

const encoder = new TextEncoder()

// `add` is synchronous and these helpers import no node module, so SHA-1 is written out here.
function sha1Hex(bytes: Uint8Array): string {
  const padded = new Uint8Array((((bytes.length + 8) >> 6) << 6) + 64)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000))
  view.setUint32(padded.length - 4, (bytes.length << 3) >>> 0)
  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
  const w = new Uint32Array(80)
  const rotate = (x: number, bits: number) => (x << bits) | (x >>> (32 - bits))
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4)
    for (let i = 16; i < 80; i++) w[i] = rotate(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1)
    let [a, b, c, d, e] = state
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c) | (~b & d) : i < 40 ? b ^ c ^ d : i < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6
      const next = (rotate(a, 5) + f + e + k + w[i]) | 0
      e = d
      d = c
      c = rotate(b, 30)
      b = a
      a = next
    }
    state[0] = (state[0] + a) | 0
    state[1] = (state[1] + b) | 0
    state[2] = (state[2] + c) | 0
    state[3] = (state[3] + d) | 0
    state[4] = (state[4] + e) | 0
  }
  return state.map((word) => (word >>> 0).toString(16).padStart(8, '0')).join('')
}

/// The id git gives an object: SHA-1 of "<kind> <byte length>\0" and the bytes.
function objectHash(kind: 'blob' | 'tree' | 'commit', body: Uint8Array): string {
  const header = encoder.encode(`${kind} ${body.length}\0`)
  const bytes = new Uint8Array(header.length + body.length)
  bytes.set(header)
  bytes.set(body, header.length)
  return sha1Hex(bytes)
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

const split = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

type Directory = Map<string, Directory | Entry>

/// An in-memory repository for tests. Blob ids are real git blob ids.
export function createMemoryRepo(): MemoryRepo {
  const blobs = new Map<ObjectId, Uint8Array>()
  const trees = new Map<ObjectId, ReadonlyMap<string, Entry>>()
  const commits = new Map<CommitSha, StoredCommit>()

  const storeFile = (path: string, spec: FileSpec): Entry => {
    const file: Exclude<FileSpec, string> = typeof spec === 'string' ? { text: spec } : spec
    const contents = [file.text, file.bytes, file.submodule].filter((part) => part !== undefined)
    if (contents.length > 1) throw new Error(`${path}: give one of text, bytes or submodule`)
    if (file.submodule !== undefined) {
      if (!/^[0-9a-f]{40}$/.test(file.submodule)) throw new Error(`${path}: a submodule points at 40 hex digits`)
      return { type: 'commit', mode: MODE_SUBMODULE, oid: file.submodule as ObjectId }
    }
    const bytes = file.bytes ?? encoder.encode(file.text ?? '')
    const oid = objectHash('blob', bytes) as ObjectId
    blobs.set(oid, bytes)
    return { type: 'blob', mode: file.mode ?? MODE_FILE, oid }
  }

  const storeTree = (directory: Directory): Entry => {
    const entries = new Map<string, Entry>()
    for (const [name, child] of [...directory].sort(([x], [y]) => (x < y ? -1 : 1))) {
      entries.set(name, child instanceof Map ? storeTree(child) : child)
    }
    const listing = [...entries].map(([name, entry]) => [name, entry.type, entry.mode, entry.oid])
    const oid = objectHash('tree', encoder.encode(JSON.stringify(listing))) as ObjectId
    trees.set(oid, entries)
    return { type: 'tree', mode: MODE_TREE, oid }
  }

  const rootOf = (commit: CommitSha): Entry | null => {
    const stored = commits.get(commit)
    return stored === undefined ? null : { type: 'tree', mode: MODE_TREE, oid: stored.tree }
  }

  const entryAt = (commit: CommitSha, path: string): Entry | null => {
    let entry = rootOf(commit)
    for (const name of path.split('/')) {
      if (entry === null || entry.type !== 'tree') return null
      entry = trees.get(entry.oid)?.get(name) ?? null
    }
    return entry
  }

  const sources = (): MemorySources => {
    const log = { treeCalls: 0, treeLookups: 0, blobCalls: 0, blobs: [] as ObjectId[] }
    const hiddenTrees = new Map<string, UnknownWhy>()
    const hiddenBlobs = new Map<ObjectId, UnknownWhy>()
    const treeFaults = new Map<number, unknown>()
    const blobFaults = new Map<number, unknown>()
    const unknown = (why: UnknownWhy) => ({ kind: 'unknown', why }) as const
    return {
      log,
      hideTree: (commit, dir, why = 'missing') => void hiddenTrees.set(`${commit}:${dir}`, why),
      hideBlob: (oid, why = 'missing') => void hiddenBlobs.set(oid, why),
      failTreesAt: (call, error) => void treeFaults.set(call, error),
      failBlobsAt: (call, error) => void blobFaults.set(call, error),
      trees: {
        async listTrees(lookups) {
          const call = log.treeCalls++
          log.treeLookups += lookups.length
          if (treeFaults.has(call)) throw treeFaults.get(call)
          return lookups.map((lookup): TreeAnswer => {
            const hidden = hiddenTrees.get(`${lookup.commit}:${lookup.dir}`)
            if (hidden !== undefined) return unknown(hidden)
            const found = lookup.dir === '' ? rootOf(lookup.commit) : entryAt(lookup.commit, lookup.dir)
            const entries = found?.type === 'tree' ? trees.get(found.oid) : undefined
            if (found === null || entries === undefined) return unknown('missing')
            if (lookup.oid !== undefined && lookup.oid !== found.oid) return unknown('mismatch')
            return { kind: 'listing', oid: found.oid, entries }
          })
        },
      },
      blobs: {
        async getBlobs(requests) {
          const call = log.blobCalls++
          if (blobFaults.has(call)) throw blobFaults.get(call)
          const answers = new Map<ObjectId, BlobAnswer>()
          for (const { oid, maxBytes } of requests) {
            log.blobs.push(oid)
            const bytes = blobs.get(oid)
            const hidden = hiddenBlobs.get(oid)
            if (hidden !== undefined || bytes === undefined) {
              answers.set(oid, unknown(hidden ?? 'missing'))
              continue
            }
            if (bytes.length > maxBytes) {
              answers.set(oid, { kind: 'too-large', size: bytes.length })
              continue
            }
            const text = bytes.subarray(0, BINARY_PROBE_BYTES).includes(0) ? null : decodeText(bytes)
            answers.set(oid, text === null ? { kind: 'binary' } : { kind: 'text', text })
          }
          return answers
        },
      },
    }
  }

  return {
    commit: (sha) => commits.get(sha) ?? null,
    tree: (oid) => trees.get(oid) ?? null,
    blob: (oid) => blobs.get(oid) ?? null,
    add(files: Files, meta: CommitMeta = {}) {
      const root: Directory = new Map()
      for (const [path, spec] of Object.entries(files)) {
        const names = path.split('/')
        if (names.includes('')) throw new Error(`${JSON.stringify(path)} is not a path`)
        let directory = root
        for (const name of names.slice(0, -1)) {
          let child = directory.get(name)
          if (child === undefined) {
            child = new Map()
            directory.set(name, child)
          }
          if (!(child instanceof Map)) throw new Error(`${path}: ${name} is a file and a directory`)
          directory = child
        }
        const name = names[names.length - 1]
        if (directory.has(name)) throw new Error(`${path} is a file and a directory`)
        directory.set(name, storeFile(path, spec))
      }
      const stored = {
        tree: storeTree(root).oid,
        parents: meta.parents ?? [],
        message: meta.message ?? 'commit',
        authorName: meta.authorName ?? 'A',
        authorEmail: meta.authorEmail ?? 'a@example.com',
        authorDate: meta.authorDate ?? '2026-01-01T00:00:00Z',
      }
      const sha = objectHash('commit', encoder.encode(JSON.stringify(stored))) as CommitSha
      commits.set(sha, { sha, ...stored })
      return sha
    },
    entryAt,
    textAt(commit, path) {
      const entry = entryAt(commit, path)
      const bytes = entry?.type === 'blob' ? blobs.get(entry.oid) : undefined
      return bytes === undefined ? null : decodeText(bytes)
    },
    sources,
  }
}

/// `count` lines "<prefix> 1\n" to "<prefix> <count>\n".
export function lines(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}\n`).join('')
}

/// Replaces 1-based lines of `text`. A replacement may hold several lines or
/// none. Naming a line the text does not have is an error.
export function edit(text: string, replacements: Readonly<Record<number, string>>): string {
  const all = split(text)
  for (const key of Object.keys(replacements)) {
    const line = Number(key)
    if (!Number.isInteger(line) || line < 1 || line > all.length) {
      throw new Error(`edit: no line ${key} in a text of ${all.length} lines`)
    }
  }
  return all.map((line, index) => replacements[index + 1] ?? line).join('')
}
