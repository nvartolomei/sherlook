import { describe, expect, it } from 'vitest'
import type { CommitSha, ObjectId } from '../core/types.ts'
import { createMemoryRepo, edit, lines } from './repo.ts'
import type { RepoModule } from './types.ts'
import * as repoModule from './repo.ts'

const conforms: RepoModule = repoModule
void conforms

async function gitBlobId(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`)
  const all = new Uint8Array(header.length + bytes.length)
  all.set(header)
  all.set(bytes, header.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', all))
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

describe('createMemoryRepo', () => {
  it('gives blobs the ids git gives them', () => {
    const repo = createMemoryRepo()
    const commit = repo.add({ empty: '', hello: 'hello\n', doc: 'what is up, doc?', cafe: 'café\n' })
    expect(repo.entryAt(commit, 'empty')?.oid).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    expect(repo.entryAt(commit, 'hello')?.oid).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
    expect(repo.entryAt(commit, 'doc')?.oid).toBe('bd9dbf5aae1a3862dd1526723246b20206e5fc37')
    expect(repo.entryAt(commit, 'cafe')?.oid).toBe('572eb43fe8e34fb87d01c69e01151ff696022924')
  })

  it('hashes as crypto.subtle does, for every length around the block boundaries and for a long file', async () => {
    const repo = createMemoryRepo()
    const contents = [...Array.from({ length: 200 }, (_, length) => new Uint8Array(length).map((_, index) => (index * 31 + length) & 0xff)), new Uint8Array(100_003).map((_, index) => (index * 7) & 0xff)]
    const commit = repo.add(Object.fromEntries(contents.map((bytes, index) => [`f${index}`, { bytes }])))
    for (const [index, bytes] of contents.entries()) {
      expect(repo.entryAt(commit, `f${index}`), `length ${bytes.length}`).toMatchObject({ type: 'blob', oid: await gitBlobId(bytes) })
    }
  })

  it('stores files of every kind with their mode and content', () => {
    const repo = createMemoryRepo()
    const commit = repo.add({
      'a.txt': 'a\n',
      'bin/run': { text: 'echo\n', mode: 0o100755 },
      'bin/link': { text: 'run', mode: 0o120000 },
      vendor: { submodule: '1'.repeat(40) },
      'data.bin': { bytes: new Uint8Array([1, 0, 2]) },
    })
    expect(repo.entryAt(commit, 'a.txt')).toMatchObject({ type: 'blob', mode: 0o100644 })
    expect(repo.entryAt(commit, 'bin/run')).toMatchObject({ type: 'blob', mode: 0o100755 })
    expect(repo.entryAt(commit, 'bin/link')).toMatchObject({ type: 'blob', mode: 0o120000 })
    expect(repo.entryAt(commit, 'vendor')).toEqual({ type: 'commit', mode: 0o160000, oid: '1'.repeat(40) })
    expect(repo.entryAt(commit, 'bin')).toMatchObject({ type: 'tree', mode: 0o040000 })
    expect(repo.entryAt(commit, 'missing')).toBeNull()
    expect(repo.entryAt(commit, 'a.txt/below')).toBeNull()
    expect(repo.entryAt(commit, '')).toBeNull()
    expect(repo.textAt(commit, 'bin/link')).toBe('run')
    expect(repo.textAt(commit, 'bin')).toBeNull()
    expect(repo.textAt(commit, 'vendor')).toBeNull()
    expect(repo.textAt(commit, 'missing')).toBeNull()
    expect([...(repo.blob(repo.entryAt(commit, 'data.bin')?.oid as ObjectId) ?? [])]).toEqual([1, 0, 2])
    expect([...(repo.tree(repo.entryAt(commit, 'bin')?.oid as ObjectId)?.keys() ?? [])]).toEqual(['link', 'run'])
  })

  it('reads text exactly as stored, a byte-order mark included, and gives null for bytes that are not UTF-8', () => {
    const repo = createMemoryRepo()
    const commit = repo.add({ bom: '﻿a\r\nb', latin1: { bytes: new Uint8Array([0x63, 0xe9]) } })
    expect(repo.textAt(commit, 'bom')).toBe('﻿a\r\nb')
    expect(repo.textAt(commit, 'latin1')).toBeNull()
  })

  it('gives equal content equal ids: trees by their entries, commits by their tree and facts', () => {
    const repo = createMemoryRepo()
    const files = { 'd/x': 'x\n', 'd/y': 'y\n', z: 'z\n' }
    const first = repo.add(files)
    expect(repo.add({ z: 'z\n', 'd/y': 'y\n', 'd/x': 'x\n' })).toBe(first)
    const reworded = repo.add(files, { message: 'other', parents: [first] })
    expect(reworded).not.toBe(first)
    expect(repo.commit(reworded)).toMatchObject({ sha: reworded, tree: repo.commit(first)?.tree, parents: [first], message: 'other' })
    const changed = repo.add({ ...files, 'd/x': 'x2\n' })
    expect(repo.commit(changed)?.tree).not.toBe(repo.commit(first)?.tree)
    expect(repo.entryAt(changed, 'd')?.oid).not.toBe(repo.entryAt(first, 'd')?.oid)
    expect(repo.entryAt(changed, 'z')).toEqual(repo.entryAt(first, 'z'))
    const executable = repo.add({ ...files, 'd/x': { text: 'x\n', mode: 0o100755 } })
    expect(repo.entryAt(executable, 'd/x')?.oid).toBe(repo.entryAt(first, 'd/x')?.oid)
    expect(repo.entryAt(executable, 'd')?.oid).not.toBe(repo.entryAt(first, 'd')?.oid)
    expect(first).toMatch(/^[0-9a-f]{40}$/)
    expect(repo.commit('0'.repeat(40) as CommitSha)).toBeNull()
  })

  it('refuses fixtures that cannot be a tree', () => {
    const repo = createMemoryRepo()
    expect(() => repo.add({ p: 'x', 'p/q': 'y' })).toThrow('file and a directory')
    expect(() => repo.add({ 'p/q': 'y', p: 'x' })).toThrow('file and a directory')
    expect(() => repo.add({ 'a//b': 'x' })).toThrow('not a path')
    expect(() => repo.add({ '': 'x' })).toThrow('not a path')
    expect(() => repo.add({ f: { text: 'x', bytes: new Uint8Array(1) } })).toThrow('one of')
    expect(() => repo.add({ f: { submodule: 'abc' } })).toThrow('40 hex')
  })

  describe('sources', () => {
    const setup = () => {
      const repo = createMemoryRepo()
      const commit = repo.add({ 'a.txt': 'a\n', 'd/b.txt': 'b\n', 'd/e/c.bin': { bytes: new Uint8Array([0, 1]) }, latin1: { bytes: new Uint8Array([0xe9]) } })
      return { repo, commit, sources: repo.sources() }
    }

    it('answer tree lookups by position, with the listing or with why there is none', async () => {
      const { repo, commit, sources } = setup()
      const d = repo.entryAt(commit, 'd')?.oid as ObjectId
      const answers = await sources.trees.listTrees([
        { commit, dir: '' },
        { commit, dir: 'd', oid: d },
        { commit, dir: 'd' },
        { commit, dir: 'd', oid: '0'.repeat(40) as ObjectId },
        { commit, dir: 'nowhere' },
        { commit, dir: 'a.txt' },
        { commit: '0'.repeat(40) as CommitSha, dir: '' },
        { commit, dir: '' },
      ])
      expect(answers.map((answer) => (answer.kind === 'listing' ? [...answer.entries.keys()] : answer.why))).toEqual([
        ['a.txt', 'd', 'latin1'],
        ['b.txt', 'e'],
        ['b.txt', 'e'],
        'mismatch',
        'missing',
        'missing',
        'missing',
        ['a.txt', 'd', 'latin1'],
      ])
      expect(answers[1]).toMatchObject({ kind: 'listing', oid: d })
      expect(await sources.trees.listTrees([])).toEqual([])
      expect(sources.log).toMatchObject({ treeCalls: 2, treeLookups: 8 })
    })

    it('answer every blob asked for: text, binary, or why it is unknown', async () => {
      const { repo, commit, sources } = setup()
      const oid = (path: string) => repo.entryAt(commit, path)?.oid as ObjectId
      const unknownId = 'f'.repeat(40) as ObjectId
      const asked = [oid('a.txt'), oid('d/e/c.bin'), oid('latin1'), unknownId, oid('a.txt')]
      const answers = await sources.blobs.getBlobs(asked.map((id) => ({ oid: id, maxBytes: 100 })))
      expect([...answers]).toEqual([
        [oid('a.txt'), { kind: 'text', text: 'a\n' }],
        [oid('d/e/c.bin'), { kind: 'binary' }],
        [oid('latin1'), { kind: 'binary' }],
        [unknownId, { kind: 'unknown', why: 'missing' }],
      ])
      expect((await sources.blobs.getBlobs([])).size).toBe(0)
      expect(sources.log).toMatchObject({ blobCalls: 2, blobs: asked })
    })

    it('answer a blob over the request’s bound with its size and no content, whether it is text or not', async () => {
      const { repo, commit, sources } = setup()
      const oid = (path: string) => repo.entryAt(commit, path)?.oid as ObjectId
      const sized = async (path: string, maxBytes: number) => (await sources.blobs.getBlobs([{ oid: oid(path), maxBytes }])).get(oid(path))
      const size = repo.blob(oid('d/e/c.bin'))?.length ?? 0
      expect(await sized('a.txt', 1)).toEqual({ kind: 'too-large', size: 2 })
      expect(await sized('a.txt', 2)).toEqual({ kind: 'text', text: 'a\n' })
      expect(await sized('a.txt', Infinity)).toEqual({ kind: 'text', text: 'a\n' })
      expect(await sized('d/e/c.bin', size - 1)).toEqual({ kind: 'too-large', size })
      expect(await sized('d/e/c.bin', size)).toEqual({ kind: 'binary' })
    })

    it('take faults: a hidden tree or blob is unknown from then on, and a failed call rejects with the value given', async () => {
      const { repo, commit, sources } = setup()
      const a = repo.entryAt(commit, 'a.txt')?.oid as ObjectId
      sources.hideTree(commit, 'd')
      sources.hideTree(commit, '', 'failed')
      sources.hideBlob(a, 'mismatch')
      expect(await sources.trees.listTrees([{ commit, dir: 'd' }, { commit, dir: '' }, { commit, dir: 'd/e' }])).toMatchObject([{ kind: 'unknown', why: 'missing' }, { kind: 'unknown', why: 'failed' }, { kind: 'listing' }])
      expect((await sources.blobs.getBlobs([{ oid: a, maxBytes: 100 }])).get(a)).toEqual({ kind: 'unknown', why: 'mismatch' })

      const failure = { name: 'GitHubError' }
      sources.failTreesAt(1, failure)
      sources.failBlobsAt(2, failure)
      await expect(sources.trees.listTrees([{ commit, dir: 'd/e' }])).rejects.toBe(failure)
      expect(await sources.trees.listTrees([{ commit, dir: 'd/e' }])).toMatchObject([{ kind: 'listing' }])
      expect((await sources.blobs.getBlobs([])).size).toBe(0)
      await expect(sources.blobs.getBlobs([{ oid: a, maxBytes: 100 }])).rejects.toBe(failure)
      expect(sources.log).toMatchObject({ treeCalls: 3, blobCalls: 3 })
    })

    it('are fresh each time: another pair has its own log and no faults', async () => {
      const { repo, commit, sources } = setup()
      sources.hideTree(commit, '')
      await sources.trees.listTrees([{ commit, dir: '' }])
      const other = repo.sources()
      expect(await other.trees.listTrees([{ commit, dir: '' }])).toMatchObject([{ kind: 'listing' }])
      expect(other.log.treeCalls).toBe(1)
      expect(sources.log.treeCalls).toBe(1)
    })
  })
})

describe('lines and edit', () => {
  it('lines numbers its lines from 1 under a prefix', () => {
    expect(lines(3)).toBe('line 1\nline 2\nline 3\n')
    expect(lines(2, 'g')).toBe('g 1\ng 2\n')
    expect(lines(0)).toBe('')
  })

  it('edit replaces 1-based lines with any number of lines and leaves the rest as they are', () => {
    expect(edit(lines(4), { 2: 'B\n' })).toBe('line 1\nB\nline 3\nline 4\n')
    expect(edit(lines(4), { 1: '', 3: 'x\ny\n' })).toBe('line 2\nx\ny\nline 4\n')
    expect(edit('a\nb', { 2: 'b\n' })).toBe('a\nb\n')
    expect(edit('a\r\nb', { 1: 'A\n' })).toBe('A\nb')
  })

  it('edit refuses a line the text does not have', () => {
    expect(() => edit(lines(3), { 4: 'x\n' })).toThrow('no line 4')
    expect(() => edit(lines(3), { 0: 'x\n' })).toThrow('no line 0')
  })
})
