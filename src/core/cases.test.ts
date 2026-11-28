/// The edge cases of the comparison, one per test: an amend, a rebase, a
/// conflict, a rename, a whole-file change. Every case is four in-memory
/// trees. Each run also checks, over the whole result, that the hunks turn E
/// into H2's file and back, that the counts add up, and that every line
/// number names that text in a real file.
import { describe, expect, it } from 'vitest'
import { applyDelta, badAccounting, badLineRefs, changedLines, expectedText } from '../testing/check.ts'
import { createMemoryRepo, edit, lines } from '../testing/repo.ts'
import type { Files } from '../testing/types.ts'
import { compare, emptyVersion } from './index.ts'
import type { CommitSha, Comparison, ConflictItem, DiffLine, RenameHints, Row } from './types.ts'

interface Trees {
  b1: Files
  h1: Files
  b2: Files
  h2: Files
}

interface Options {
  /// Rename hints of each version: head path -> path at its base.
  old?: Record<string, string>
  new?: Record<string, string>
  /// Upstream's hints: path in B2 -> path in B1. Incomplete when left out.
  upstream?: Record<string, string>
  complete?: boolean
}

const hints = (previous: Record<string, string> = {}, complete = true): RenameHints => ({ complete, previous: new Map(Object.entries(previous)) })

async function compareCommits(
  repo: ReturnType<typeof createMemoryRepo>,
  commits: { b1: CommitSha; h1: CommitSha; b2: CommitSha; h2: CommitSha },
  options: Options = {},
) {
  const sources = repo.sources()
  let asked = 0
  const outcome = await compare(
    {
      old: { base: commits.b1, head: commits.h1 },
      new: { base: commits.b2, head: commits.h2 },
      renames: {
        old: hints(options.old, options.complete),
        new: hints(options.new, options.complete),
        upstream: async () => {
          asked++
          return hints(options.upstream, options.upstream !== undefined)
        },
      },
      limits: { maxBlobBytes: 1 << 22, exempt: new Set() },
    },
    sources,
  )
  if (outcome.kind !== 'compared') throw new Error(`refused: ${JSON.stringify(outcome.refusal)}`)
  const { comparison } = outcome
  expect(badLineRefs(repo, comparison)).toEqual([])
  expect(badAccounting(comparison)).toEqual([])

  const newText = (row: Row) => (row.paths.new === null ? '' : (repo.textAt(commits.h2, row.paths.new) ?? ''))
  /// E's text, rebuilt from H2's file by undoing the row's hunks.
  const expected = (row: Row) => {
    if (row.status !== 'changed' && row.status !== 'conflict') throw new Error(`${row.path} has no delta`)
    return expectedText(newText(row), row.delta)
  }
  for (const row of comparison.rows) {
    if ((row.status !== 'changed' && row.status !== 'conflict') || row.delta.kind !== 'lines') continue
    expect(applyDelta(expected(row), row.delta)).toBe(newText(row))
  }
  const row = (path: string) => {
    const found = comparison.rows.filter((candidate) => candidate.path === path)
    if (found.length !== 1) throw new Error(`${found.length} rows at ${path}`)
    return found[0]
  }
  return { repo, commits, sources, comparison, row, expected: (path: string) => expected(row(path)), asked }
}

function run(trees: Trees, options: Options = {}) {
  const repo = createMemoryRepo()
  return compareCommits(repo, { b1: repo.add(trees.b1), h1: repo.add(trees.h1), b2: repo.add(trees.b2), h2: repo.add(trees.h2) }, options)
}

const statuses = (comparison: Comparison) => Object.fromEntries(comparison.rows.map((row) => [row.path, row.status]))
const delta = (row: Row) => (row.status === 'changed' || row.status === 'conflict' ? row.delta : { kind: 'none' as const })
const shown = (row: Row) => changedLines(delta(row))
const changed = (row: Row): Exclude<DiffLine, { op: 'context' }>[] => {
  const d = delta(row)
  return d.kind === 'lines' ? d.hunks.flatMap((hunk) => hunk.lines).flatMap((line) => (line.op === 'context' ? [] : [line])) : []
}
const counts = (row: Row) => {
  const d = delta(row)
  return d.kind === 'lines' ? [d.added, d.addedFromUpstream, d.removed] : d.kind
}
const octal = (mode: number) => mode.toString(8).padStart(6, '0')
const labels = (row: Row) =>
  row.labels.map((label) => {
    if (label.kind === 'mode') return `mode ${octal(label.from)} -> ${octal(label.to)}`
    if (label.kind === 'file-kind') return `${label.from} -> ${label.to}`
    if (label.kind === 'renamed') return `renamed from ${label.from}`
    if (label.kind === 'moved') return `moved ${label.base} > ${label.old}, ${label.new}`
    return label.kind
  })
const conflicts = (row: Row): readonly ConflictItem[] => (row.status === 'conflict' ? row.conflicts : [])
const region = (r: ConflictItem['v1']) => (r.kind === 'lines' ? { start: r.start, lines: r.lines } : r.kind)

const base = lines(12)
const rebase = {
  b1: { 'f.txt': base, 'g.txt': lines(5, 'g'), 'dir/h.txt': lines(3, 'h') },
  b2: { 'f.txt': edit(base, { 10: 'U10\n' }), 'g.txt': edit(lines(5, 'g'), { 1: 'U\n' }), 'dir/h.txt': lines(4, 'h') },
}
/// V1 and upstream both change line 3 of f.txt; upstream also changes line 10.
const conflicting = {
  b1: rebase.b1,
  h1: { ...rebase.b1, 'f.txt': edit(base, { 3: 'A3\n' }) },
  b2: { ...rebase.b2, 'f.txt': edit(base, { 3: 'U3\n', 10: 'U10\n' }) },
}

describe('the base did not move', () => {
  it('amend or extra commit: the delta is diff(H1, H2) and no base blob is fetched', async () => {
    const b = { 'f.txt': base, 'g.txt': lines(5, 'g') }
    const { comparison, row, expected, sources, repo, commits } = await run({
      b1: b,
      h1: { ...b, 'f.txt': edit(base, { 3: 'A3\n' }) },
      b2: b,
      h2: { ...b, 'f.txt': edit(base, { 3: 'A3 again\n', 8: 'A8\n' }) },
    })
    expect(statuses(comparison)).toEqual({ 'f.txt': 'changed' })
    expect(shown(row('f.txt'))).toEqual(['-h1:3 A3\n', '+h2:3 A3 again\n', '-h1:8 line 8\n', '+h2:8 A8\n'])
    expect(expected('f.txt')).toBe(edit(base, { 3: 'A3\n' }))
    expect(sources.log.blobs).toHaveLength(2)
    expect(sources.log.blobs).not.toContain(repo.entryAt(commits.b1, 'f.txt')?.oid)
  })

  it('added and deleted files: all of N added, all of E removed, and a file both versions deleted is identical', async () => {
    const { row, comparison } = await run({
      b1: { 'k.txt': 'k\n', 'del-by-both.txt': lines(3), 'del-by-v2.txt': lines(3) },
      h1: { 'k.txt': 'k1\n', 'del-by-v2.txt': lines(3) },
      b2: { 'k.txt': 'k\n', 'del-by-both.txt': lines(3), 'del-by-v2.txt': edit(lines(3), { 1: 'U1\n' }) },
      h2: { 'k.txt': 'k1\n', 'add-by-v2.txt': lines(4) },
    })
    expect(statuses(comparison)).toEqual({ 'add-by-v2.txt': 'changed', 'del-by-both.txt': 'identical', 'del-by-v2.txt': 'changed', 'k.txt': 'identical' })
    expect(labels(row('add-by-v2.txt'))).toEqual(['added'])
    expect(shown(row('add-by-v2.txt'))).toEqual([1, 2, 3, 4].map((n) => `+h2:${n} line ${n}\n`))
    expect(labels(row('del-by-v2.txt'))).toEqual(['only-new', 'removed'])
    expect(shown(row('del-by-v2.txt'))).toEqual(['-b2:1 U1\n', '-b2:2 line 2\n', '-b2:3 line 3\n'])
  })
})

describe('conflicts are never silent', () => {
  it('rebase with a resolved conflict: a flagged item with V1’s text, upstream’s change and V2’s text', async () => {
    const { comparison, row, expected } = await run({ ...conflicting, h2: { ...rebase.b2, 'f.txt': edit(base, { 3: 'A3 and U3\n', 10: 'U10\n' }) } })
    const r = row('f.txt')
    expect(statuses(comparison)).toEqual({ 'f.txt': 'conflict' })
    expect(shown(r)).toEqual(['-h1:3 A3\n', '+h2:3 A3 and U3\n'])
    expect(changed(r).map((line) => line.conflict)).toEqual([0, 0])
    expect(expected('f.txt')).toBe(edit(base, { 3: 'A3\n', 10: 'U10\n' }))
    const [item] = conflicts(r)
    expect(conflicts(r)).toHaveLength(1)
    expect(item).toMatchObject({
      scope: 'lines',
      v1: { kind: 'lines', start: 3, lines: ['A3\n'] },
      base: { kind: 'lines', start: 3, lines: ['line 3\n'] },
      upstream: { kind: 'lines', start: 3, lines: ['U3\n'] },
      v2: { kind: 'lines', start: 3, lines: ['A3 and U3\n'] },
      resolution: 'other',
    })
    expect(changedLines(item.upstreamChange)).toEqual(['-b1:3 line 3\n', '+b2:3 U3\n'])
    expect(changedLines(item.v1Change)).toEqual(['-b1:3 line 3\n', '+h1:3 A3\n'])
    expect(changedLines(item.v2Change)).toEqual(['-b2:3 U3\n', '+h2:3 A3 and U3\n'])
    expect(comparison.summary).toMatchObject({ added: 1, addedFromUpstream: 0, removed: 1, verdict: 'differs' })
  })
})

describe('a file-level conflict takes V1’s entry', () => {
  const deleted = {
    b1: { 'f.txt': lines(6), 'k.txt': 'k\n' },
    h1: { 'k.txt': 'k\n' },
    b2: { 'f.txt': edit(lines(6), { 2: 'U2\n' }), 'k.txt': 'k\n' },
  }

  it('V1 deleted, upstream modified: a file-level conflict whether V2 keeps the deletion (no changed lines, upstream’s change beside it) or brings upstream’s file back (every added line upstream’s)', async () => {
    const kept = await run({ ...deleted, h2: { 'k.txt': 'k\n' } })
    const r = kept.row('f.txt')
    expect(statuses(kept.comparison)).toEqual({ 'f.txt': 'conflict' })
    expect(delta(r)).toEqual({ kind: 'none' })
    expect(labels(r)).toEqual([])
    const [item] = conflicts(r)
    expect(item).toMatchObject({ scope: 'file', sides: { v1: 'deleted', upstream: 'modified' }, resolution: 'kept-v1' })
    expect([item.v1, item.base, item.upstream, item.v2].map(region)).toEqual([
      'absent',
      { start: 1, lines: [1, 2, 3, 4, 5, 6].map((n) => `line ${n}\n`) },
      { start: 1, lines: ['line 1\n', 'U2\n', 'line 3\n', 'line 4\n', 'line 5\n', 'line 6\n'] },
      'absent',
    ])
    expect(changedLines(item.upstreamChange)).toEqual(['-b1:2 line 2\n', '+b2:2 U2\n'])
    expect(changedLines(item.v1Change)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `-b1:${n} line ${n}\n`))
    expect(kept.comparison.summary).toMatchObject({ counts: { conflict: 1, 'not-compared': 0 }, verdict: 'differs' })

    const back = await run({ ...deleted, h2: { 'f.txt': edit(lines(6), { 2: 'U2\n' }), 'k.txt': 'k\n' } })
    const b = back.row('f.txt')
    expect(b.status).toBe('conflict')
    expect(labels(b)).toEqual(['added'])
    expect(counts(b)).toEqual([6, 6, 0])
    expect(changed(b).every((line) => line.conflict === 0)).toBe(true)
    expect(conflicts(b)[0]).toMatchObject({ resolution: 'took-upstream', v2Change: { kind: 'none' } })
    expect(back.comparison.summary).toMatchObject({ added: 6, addedFromUpstream: 6 })
  })

  it('both added the same path with different content: diff(H1[p], H2[p]), flagged, with upstream’s file beside it', async () => {
    const { row } = await run({
      b1: { 'k.txt': 'k\n' },
      h1: { 'k.txt': 'k\n', 'n.txt': 'a1\na2\n' },
      b2: { 'k.txt': 'k\n', 'n.txt': 'u1\nu2\n' },
      h2: { 'k.txt': 'k\n', 'n.txt': 'a1\na2\nu2\n' },
    })
    const r = row('n.txt')
    expect(r.status).toBe('conflict')
    expect(shown(r)).toEqual(['+h2:3 u2\n'])
    expect(changed(r)).toMatchObject([{ conflict: 0, origin: 'upstream' }])
    const [item] = conflicts(r)
    expect(item).toMatchObject({ scope: 'file', sides: { v1: 'added', upstream: 'added' }, resolution: 'other' })
    expect([item.v1, item.base, item.upstream, item.v2].map(region)).toEqual([
      { start: 1, lines: ['a1\n', 'a2\n'] },
      'absent',
      { start: 1, lines: ['u1\n', 'u2\n'] },
      { start: 1, lines: ['a1\n', 'a2\n', 'u2\n'] },
    ])
    expect(changedLines(item.upstreamChange)).toEqual(['+b2:1 u1\n', '+b2:2 u2\n'])
  })
})

describe('whole-file cases are labels on a row', () => {
  it('binary or non-UTF-8 file: compared by id, a binary V1 or V2 added included; changed by V1 and by upstream, not compared', async () => {
    const bin = (n: number) => ({ bytes: new Uint8Array([0, 1, 2, n, 0xff, 0xfe]) })
    const latin1 = (...extra: number[]) => ({ bytes: new Uint8Array([0x63, 0x61, 0x66, 0xe9, ...extra, 0x0a]) })
    const { comparison, row } = await run({
      b1: { 'same.bin': bin(1), 'v2.bin': bin(1), 'both.bin': bin(1), 'latin1.txt': latin1() },
      h1: { 'same.bin': bin(2), 'v2.bin': bin(2), 'both.bin': bin(2), 'latin1.txt': latin1(0x21), 'by-v1.png': bin(5) },
      b2: { 'same.bin': bin(1), 'v2.bin': bin(1), 'both.bin': bin(3), 'latin1.txt': latin1() },
      h2: { 'same.bin': bin(2), 'v2.bin': bin(4), 'both.bin': bin(2), 'latin1.txt': latin1(0x3f), 'by-v1.png': bin(6), 'by-v2.png': bin(7) },
    })
    expect(statuses(comparison)).toEqual({ 'both.bin': 'not-compared', 'by-v1.png': 'changed', 'by-v2.png': 'changed', 'latin1.txt': 'changed', 'same.bin': 'identical', 'v2.bin': 'changed' })
    expect(row('same.bin')).toMatchObject({ by: 'entry' })
    expect(delta(row('v2.bin'))).toEqual({ kind: 'binary' })
    expect(delta(row('latin1.txt'))).toEqual({ kind: 'binary' })
    expect(row('by-v1.png')).toMatchObject({ delta: { kind: 'binary' }, labels: [] })
    expect(row('by-v2.png')).toMatchObject({ delta: { kind: 'binary' }, labels: [{ kind: 'added' }] })
    expect(row('both.bin')).toMatchObject({ reason: { kind: 'binary-both-changed' }, fallbacks: [{ from: 'b2', delta: { kind: 'binary' } }, { from: 'h1', delta: { kind: 'none' } }] })
  })

  it('mode-only change: a label on the row, no lines and no blob; a chmod by V1 and an edit upstream merge by ids', async () => {
    const { comparison, row, sources } = await run({
      b1: { 'run.sh': 'echo\n', 'both.sh': lines(4), 'k.txt': 'k\n' },
      h1: { 'run.sh': 'echo\n', 'both.sh': { text: lines(4), mode: 0o100755 }, 'k.txt': 'k1\n' },
      b2: { 'run.sh': 'echo\n', 'both.sh': edit(lines(4), { 2: 'U2\n' }), 'k.txt': 'k\n' },
      h2: { 'run.sh': { text: 'echo\n', mode: 0o100755 }, 'both.sh': { text: edit(lines(4), { 2: 'U2\n' }), mode: 0o100755 }, 'k.txt': 'k1\n' },
    })
    expect(statuses(comparison)).toEqual({ 'both.sh': 'identical', 'k.txt': 'identical', 'run.sh': 'changed' })
    expect(labels(row('run.sh'))).toEqual(['only-new', 'mode 100644 -> 100755'])
    expect(delta(row('run.sh'))).toEqual({ kind: 'none' })
    expect(sources.log.blobCalls).toBe(0)
  })

  it('symlink or submodule: a symlink’s target is one line; a submodule shows two commit ids and no line numbers', async () => {
    const link = (target: string) => ({ text: target, mode: 0o120000 })
    const sub = (digit: string) => ({ submodule: digit.repeat(40) })
    const { row, sources, repo, commits } = await run({
      b1: { link: link('target1'), sub: sub('1'), 'k.txt': 'k\n' },
      h1: { link: link('target1'), sub: sub('1'), 'k.txt': 'k1\n' },
      b2: { link: link('target1'), sub: sub('1'), 'k.txt': 'k\n' },
      h2: { link: link('target2'), sub: sub('2'), 'k.txt': 'k1\n' },
    })
    expect(shown(row('link'))).toEqual(['-h1:1 target1', '+h2:1 target2'])
    expect(labels(row('link'))).toEqual(['only-new', 'symlink -> symlink'])
    expect(row('sub').status).toBe('changed')
    expect(delta(row('sub'))).toEqual({ kind: 'submodule', from: '1'.repeat(40), to: '2'.repeat(40) })
    expect(labels(row('sub'))).toEqual(['only-new', 'submodule -> submodule'])
    expect(sources.log.blobs).toEqual([repo.entryAt(commits.h1, 'link')?.oid, repo.entryAt(commits.h2, 'link')?.oid])
  })

  it('CRLF against LF, or end-of-file newline changed: the changed lines are marked as differing in their ending only, pair by pair from the start of a run, and nothing else is', async () => {
    const withV1 = edit(lines(4), { 1: 'A1\n' })
    const { comparison, row } = await run({
      b1: { 'crlf.txt': lines(4), 'eof.txt': lines(5, 'g'), 'noeol.txt': 'a\nb\nc', 'mixed.txt': 'one\ntwo\nthree\n', 'last.txt': 'a\nlast', 'grow.txt': 'a\nd', 'cr.txt': 'a\r\r\nb\nlast\r' },
      h1: { 'crlf.txt': withV1, 'eof.txt': edit(lines(5, 'g'), { 1: 'G1\n' }), 'noeol.txt': 'a\nb\nc\nd', 'mixed.txt': 'one\ntwo\nthree\nfour\n', 'last.txt': 'A\nlast', 'grow.txt': 'a\nd', 'cr.txt': 'a\r\r\nb\nlast\r' },
      b2: { 'crlf.txt': lines(4), 'eof.txt': lines(5, 'g'), 'noeol.txt': 'A\nb\nc', 'mixed.txt': 'one\ntwo\nthree\n', 'last.txt': 'a\nlast', 'grow.txt': 'a\nd', 'cr.txt': 'a\r\r\nb\nlast\r' },
      h2: {
        'crlf.txt': withV1.replaceAll('\n', '\r\n'),
        'eof.txt': edit(lines(5, 'g'), { 1: 'G1\n', 5: 'g 5' }),
        'noeol.txt': 'A\nb\nc\nd',
        'mixed.txt': 'one\r\nTWO\nthree\nfour\n',
        'last.txt': 'A\nlast\n',
        'grow.txt': 'a\nd\ne\n',
        'cr.txt': 'a\r\nb\nlast\n',
      },
    })
    expect(statuses(comparison)).toEqual({ 'cr.txt': 'changed', 'crlf.txt': 'changed', 'eof.txt': 'changed', 'grow.txt': 'changed', 'last.txt': 'changed', 'mixed.txt': 'changed', 'noeol.txt': 'identical' })
    expect(counts(row('crlf.txt'))).toEqual([4, 0, 4])
    expect(changed(row('crlf.txt')).every((line) => line.endingOnly)).toBe(true)
    const marks = (path: string) => changed(row(path)).map((line) => [line.op, line.text, line.endingOnly])
    expect(marks('eof.txt')).toEqual([
      ['removed', 'g 5\n', true],
      ['added', 'g 5', true],
    ])
    expect(marks('mixed.txt')).toEqual([
      ['removed', 'one\n', true],
      ['removed', 'two\n', false],
      ['added', 'one\r\n', true],
      ['added', 'TWO\n', false],
    ])
    expect(marks('last.txt')).toEqual([
      ['removed', 'last', true],
      ['added', 'last\n', true],
    ])
    expect(marks('grow.txt')).toEqual([
      ['removed', 'd', true],
      ['added', 'd\n', true],
      ['added', 'e\n', false],
    ])
    // One terminator is stripped: a stray CR before CRLF is content, and a lone final CR is a terminator.
    expect(marks('cr.txt')).toEqual([
      ['removed', 'a\r\r\n', false],
      ['added', 'a\r\n', false],
      ['removed', 'last\r', true],
      ['added', 'last\n', true],
    ])
  })
})

describe('rows are files by identity', () => {
  const renamed = {
    b1: { 'old.c': base },
    h1: { 'new.c': edit(base, { 3: 'A3\n' }) },
    b2: { 'old.c': edit(base, { 10: 'U10\n' }) },
    h2: { 'new.c': edit(base, { 3: 'A3\n', 6: 'V2\n', 10: 'U10\n' }) },
  }

  it('rename in V1 and V2: one row, labelled, merged against the old path', async () => {
    const { comparison, row, expected } = await run(renamed, { old: { 'new.c': 'old.c' }, new: { 'new.c': 'old.c' } })
    expect(statuses(comparison)).toEqual({ 'new.c': 'changed' })
    expect(row('new.c')).toMatchObject({ key: 'old.c', paths: { base: 'old.c', old: 'new.c', new: 'new.c' } })
    expect(labels(row('new.c'))).toEqual(['renamed from old.c'])
    expect(shown(row('new.c'))).toEqual(['-h1:6 line 6\n', '+h2:6 V2\n'])
    expect(expected('new.c')).toBe(edit(base, { 3: 'A3\n', 10: 'U10\n' }))
    expect(comparison.renamesFollowed).toBe(true)
  })

  it('rename in V1 and V2 with a hint from one version only, either one: the same row', async () => {
    const both = await run(renamed, { old: { 'new.c': 'old.c' }, new: { 'new.c': 'old.c' } })
    for (const one of [{ old: { 'new.c': 'old.c' } }, { new: { 'new.c': 'old.c' } }]) {
      expect((await run(renamed, one)).comparison.rows).toEqual(both.comparison.rows)
    }
  })

  it('rename in one version only, whether upstream touched the file or not: one row with no changed lines; falsified by a removed and an added file, or by "V1 deleted, upstream modified"', async () => {
    for (const [upstream, k2] of [[base, 'k2\n'], [edit(base, { 10: 'U10\n' }), 'k\n']]) {
      const { comparison, row, sources } = await run(
        {
          b1: { 'old.c': base, 'k.txt': 'k\n' },
          h1: { 'old.c': edit(base, { 3: 'A3\n' }), 'k.txt': 'k\n' },
          b2: { 'old.c': upstream, 'k.txt': k2 },
          h2: { 'new.c': edit(upstream, { 3: 'A3\n' }), 'k.txt': k2 },
        },
        { new: { 'new.c': 'old.c' } },
      )
      expect(statuses(comparison)).toEqual({ 'new.c': 'changed' })
      expect(labels(row('new.c'))).toEqual(['moved old.c > old.c, new.c'])
      expect(delta(row('new.c'))).toEqual({ kind: 'none' })
      if (upstream === base) expect(sources.log.blobCalls).toBe(0)
    }
  })

  it('rename to different paths in V1 and V2, with an edit in V2: one row naming both paths, only the edit shown', async () => {
    const { comparison, row } = await run(
      {
        b1: { 'old.c': base },
        h1: { 'new1.c': edit(base, { 3: 'A3\n' }) },
        b2: { 'old.c': edit(base, { 10: 'U10\n' }) },
        h2: { 'new2.c': edit(base, { 3: 'A3\n', 6: 'V2\n', 10: 'U10\n' }) },
      },
      { old: { 'new1.c': 'old.c' }, new: { 'new2.c': 'old.c' } },
    )
    expect(statuses(comparison)).toEqual({ 'new2.c': 'changed' })
    expect(labels(row('new2.c'))).toEqual(['moved old.c > new1.c, new2.c'])
    expect(shown(row('new2.c'))).toEqual(['-h1:6 line 6\n', '+h2:6 V2\n'])
  })

  it('V1 adds x.c and V2 renames y.c onto x.c: both head entries are rows, told apart by their keys', async () => {
    const { comparison } = await run(
      {
        b1: { 'y.c': base },
        h1: { 'y.c': base, 'x.c': lines(3, 'x') },
        b2: { 'y.c': base },
        h2: { 'x.c': edit(base, { 2: 'V2\n' }) },
      },
      { new: { 'x.c': 'y.c' } },
    )
    expect(comparison.rows.map((row) => [row.key, row.path, row.status, labels(row), counts(row)])).toEqual([
      ['x.c', 'x.c', 'changed', ['removed'], [0, 0, 3]],
      ['y.c', 'x.c', 'changed', ['moved y.c > y.c, x.c', 'only-new'], [1, 0, 1]],
    ])
  })

  it('more than 300 touched files: the walk covers them all, and renames are not followed, which the result says', async () => {
    const many = (file: (index: number) => string): Files => Object.fromEntries(Array.from({ length: 320 }, (_, index) => [`d${index % 8}/f${index}.txt`, file(index)]))
    const { comparison, sources } = await run(
      {
        b1: many(() => base),
        h1: many((index) => edit(base, { 3: `A${index}\n` })),
        b2: many(() => edit(base, { 10: 'U10\n' })),
        h2: many((index) => edit(base, { 3: `A${index}\n`, 10: 'U10\n' })),
      },
      { old: { 'd0/f0.txt': 'd1/f1.txt' }, complete: false },
    )
    expect(comparison.summary).toMatchObject({ rows: 320, counts: { identical: 320 }, verdict: 'equal' })
    expect(comparison.renamesFollowed).toBe(false)
    expect(sources.log.treeCalls).toBe(2)
  })

  it('a hint whose source the walk did not fetch is ignored', async () => {
    const b = { 'a.c': base, 'keep.c': 'k\n' }
    const { row } = await run(
      { b1: b, h1: { ...b, 'copy.c': lines(3, 'c') }, b2: b, h2: { ...b, 'copy.c': edit(lines(3, 'c'), { 2: 'V2\n' }) } },
      { old: { 'copy.c': 'keep.c' }, new: { 'copy.c': 'keep.c' } },
    )
    expect(row('copy.c')).toMatchObject({ key: 'copy.c', paths: { base: 'copy.c' } })
    expect(labels(row('copy.c'))).toEqual([])
    expect(shown(row('copy.c'))).toEqual(['-h1:2 c 2\n', '+h2:2 V2\n'])
  })

  it('non-ASCII, quoted-looking and spaced paths are ordinary paths, each its own row, sorted by code unit', async () => {
    const paths = ['Z.txt', 'a.txt', 'café.txt', 'naïve.txt', '漢字/文件.txt', 'docs b/readme.txt', '"quoted".txt', 'caf\\303\\251.txt', 'a b/c d.txt', ' leading.txt', 'tab\there.txt', 'a/b', '<img src=x onerror=alert(1)>']
    const tree = (text: (index: number) => string): Files => Object.fromEntries(paths.map((path, index) => [path, text(index)]))
    const b = tree(() => 'x\n')
    const { comparison } = await run({ b1: b, h1: b, b2: b, h2: tree((index) => `x\nedit ${index}\n`) })
    expect(comparison.rows.map((row) => row.path)).toEqual([...paths].sort())
    for (const row of comparison.rows) {
      expect(row.paths).toEqual({ base: row.path, upstream: row.path, old: row.path, new: row.path })
      expect(shown(row)).toEqual([`+h2:2 edit ${paths.indexOf(row.path)}\n`])
    }
  })

  describe('V1 renames a file onto a path where upstream added one', () => {
    const renamed = edit(base, { 3: 'A3\n' })
    const trees = { b1: { 'old.c': base }, h1: { 'new.c': renamed }, b2: { 'old.c': base, 'new.c': lines(2, 'upstream') } }
    const hinted = { old: { 'new.c': 'old.c' } }

    it('and V2 holds V1’s file there: a flagged item that says upstream’s file is not applied; falsified by rows without a conflict', async () => {
      const { comparison, row } = await run({ ...trees, h2: { 'new.c': renamed } }, hinted)
      expect(comparison.rows.map((r) => [r.key, r.status, labels(r)])).toEqual([
        ['new.c', 'conflict', []],
        ['old.c', 'identical', []],
      ])
      const r = row('new.c')
      expect(delta(r)).toEqual({ kind: 'none' })
      expect(conflicts(r)[0]).toMatchObject({ scope: 'file', sides: { v1: 'added', upstream: 'added' }, resolution: 'kept-v1' })
      expect(region(conflicts(r)[0].upstream)).toEqual({ start: 1, lines: ['upstream 1\n', 'upstream 2\n'] })
    })

    it('and V2 keeps the file at its old path: the conflict is flagged at the new path, and the old path is V2’s file added', async () => {
      const { comparison, row } = await run({ ...trees, h2: { 'old.c': renamed } }, hinted)
      expect(comparison.rows.map((r) => [r.key, r.status, labels(r), counts(r)])).toEqual([
        ['new.c', 'conflict', ['removed'], [0, 0, 12]],
        ['old.c', 'changed', ['added'], [12, 0, 0]],
      ])
      expect(conflicts(row('new.c'))[0]).toMatchObject({ sides: { v1: 'added', upstream: 'added' }, resolution: 'other', v2: { kind: 'absent' } })
    })
  })

  describe('V1 renames a file that upstream deleted', () => {
    const b1 = { 'old.c': base, 'k.txt': 'k\n' }
    const b2 = { 'k.txt': 'k\n' }
    const hinted = { old: { 'new.c': 'old.c' } }
    const item = (row: Row) => {
      const [first] = conflicts(row)
      return [row.status, labels(row), counts(row), first?.scope === 'file' ? first.sides : null, first?.resolution]
    }
    const sides = { v1: 'modified', upstream: 'deleted' }

    it('with an edit, and V2 holds V1’s file: one row, flagged, with no changed line; falsified by the file removed in one row and added in another', async () => {
      const renamed = edit(base, { 2: 'A2\n' })
      const { comparison, row } = await run({ b1, h1: { ...b2, 'new.c': renamed }, b2, h2: { ...b2, 'new.c': renamed } }, hinted)
      expect(comparison.rows.map((r) => r.key)).toEqual(['old.c'])
      expect(item(row('new.c'))).toEqual(['conflict', ['renamed from old.c'], 'none', sides, 'kept-v1'])
    })

    it('without an edit: the rename alone is V1’s change, so the row is flagged whether V2 keeps the file or drops it; falsified by "equal"', async () => {
      const kept = await run({ b1, h1: { ...b2, 'new.c': base }, b2, h2: { ...b2, 'new.c': base } }, hinted)
      expect(item(kept.row('new.c'))).toEqual(['conflict', ['renamed from old.c'], 'none', sides, 'kept-v1'])
      const dropped = await run({ b1, h1: { ...b2, 'new.c': base }, b2, h2: b2 }, hinted)
      expect(item(dropped.row('new.c'))).toEqual(['conflict', ['renamed from old.c', 'removed'], [0, 0, 12], sides, 'took-upstream'])
      expect(dropped.comparison.summary.verdict).toBe('differs')
    })
  })

  describe('rename made upstream, with upstream’s hints', () => {
    const edited = edit(base, { 3: 'A3\n' })
    const moved = { upstream: { 'lib/f.c': 'f.c' } }
    const b1 = { 'f.c': base, 'other.c': 'x\n' }
    const b2 = { 'lib/f.c': edit(base, { 10: 'U10\n' }), 'other.c': 'x\n' }

    it('V1 edits the file and V2 is the rebase: one identical row, read at the new path in B2 and H2; if V2 drops upstream’s edit, the line is numbered in B2 at the new path', async () => {
      const { comparison, row } = await run({ b1, h1: { ...b1, 'f.c': edited }, b2, h2: { ...b2, 'lib/f.c': edit(edited, { 10: 'U10\n' }) } }, moved)
      expect(comparison.rows.map((r) => [r.key, r.path, r.status, labels(r)])).toEqual([['f.c', 'lib/f.c', 'identical', ['renamed from f.c']]])
      expect(row('lib/f.c').paths).toEqual({ base: 'f.c', upstream: 'lib/f.c', old: 'f.c', new: 'lib/f.c' })
      expect(comparison.upstreamRenamesFollowed).toBe(true)
      const dropped = await run({ b1, h1: { ...b1, 'f.c': edited }, b2, h2: { ...b2, 'lib/f.c': edited } }, moved)
      expect(shown(dropped.row('lib/f.c'))).toEqual(['-b2:10 U10\n', '+h2:10 line 10\n'])
    })

    it('V1 deletes the file and V2 keeps upstream’s: flagged, V1 deleted against upstream’s move; falsified by "equal" while V1’s deletion is gone', async () => {
      const pure = { 'lib/f.c': base, 'other.c': 'x\n' }
      const { comparison, row, sources } = await run({ b1, h1: { 'other.c': 'y\n' }, b2: pure, h2: { ...pure, 'other.c': 'y\n' } }, moved)
      expect(statuses(comparison)).toEqual({ 'lib/f.c': 'conflict', 'other.c': 'identical' })
      const r = row('lib/f.c')
      expect(labels(r)).toEqual(['renamed from f.c', 'only-old', 'added'])
      expect(counts(r)).toEqual([12, 12, 0])
      expect(conflicts(r)[0]).toMatchObject({ scope: 'file', sides: { v1: 'deleted', upstream: 'modified' }, resolution: 'took-upstream', v1: { kind: 'absent' } })
      // The first pass lists the roots; the second lists them again and lib/ where B2 and H2 have it.
      expect(sources.log.treeLookups).toBe(4 + 4 + 2)
    })

    it('V1 and upstream move the file to different paths: flagged whatever V2 holds; falsified by an identical row', async () => {
      const { row } = await run(
        { b1: { 'f.c': base }, h1: { 'src/f.c': base }, b2: { 'lib/f.c': base }, h2: { 'src/f.c': base } },
        { ...moved, old: { 'src/f.c': 'f.c' } },
      )
      const r = row('src/f.c')
      expect(r.status).toBe('conflict')
      expect(conflicts(r)[0]).toMatchObject({ scope: 'file', sides: { v1: 'modified', upstream: 'modified' }, resolution: 'kept-v1' })
    })

    it('with incomplete hints, between two bases, the result says upstream’s renames were not followed; with one base there is none to follow', async () => {
      const apart = await run({ b1, h1: { ...b1, 'f.c': edited }, b2, h2: { ...b2, 'lib/f.c': edit(edited, { 10: 'U10\n' }) } })
      expect(apart.comparison.upstreamRenamesFollowed).toBe(false)
      expect(statuses(apart.comparison)).toEqual({ 'f.c': 'conflict', 'lib/f.c': 'changed' })
      expect(apart.asked).toBe(1)
      const amend = await run({ b1, h1: { ...b1, 'f.c': edited }, b2: b1, h2: b1 })
      expect(amend.comparison.upstreamRenamesFollowed).toBe(true)
      expect(amend.asked).toBe(0)
    })
  })
})

describe('comparable pairs', () => {
  it('old is "none": the empty version gives V2’s plain diff, with a rename as one row and every left number at H1, which is B2', async () => {
    const repo = createMemoryRepo()
    const b2 = repo.add({ 'f.txt': base, 'gone.txt': 'x\n', 'old.c': base, 'run.sh': 'echo\n' })
    const h2 = repo.add({ 'f.txt': edit(base, { 3: 'A3\n' }), 'new.txt': 'n\n', 'new.c': edit(base, { 5: 'R5\n' }), 'run.sh': { text: 'echo\n', mode: 0o100755 } })
    const empty = emptyVersion(b2)
    expect(empty).toEqual({ base: b2, head: b2 })
    const { comparison } = await compareCommits(repo, { b1: empty.base, h1: empty.head, b2, h2 }, { new: { 'new.c': 'old.c' } })
    expect(comparison.rows.map((row) => [row.path, row.status, labels(row), shown(row)])).toEqual([
      ['f.txt', 'changed', [], ['-h1:3 line 3\n', '+h2:3 A3\n']],
      ['gone.txt', 'changed', ['removed'], ['-h1:1 x\n']],
      ['new.c', 'changed', ['moved old.c > old.c, new.c'], ['-h1:5 line 5\n', '+h2:5 R5\n']],
      ['new.txt', 'changed', ['added'], ['+h2:1 n\n']],
      ['run.sh', 'changed', ['mode 100644 -> 100755'], []],
    ])
    expect(comparison.commits).toEqual({ b1: b2, h1: b2, b2, h2 })
  })
})

describe('what else a row shows', () => {
  it('where both sides append functions that open and close alike and V2 keeps both, every one of upstream’s lines is counted as upstream’s, in either order', async () => {
    const functions = (name: string, count: number) => Array.from({ length: count }, (_, k) => `\nfunc ${name}${k}() {\n\treturn\n}\n`).join('')
    const base = 'package p\n\nfunc main() {\n\treturn\n}\n'
    const [v1, upstream] = [functions('old', 9), functions('target', 12)]
    for (const [n, resolution] of [[upstream + v1, 'upstream-then-v1'], [v1 + upstream, 'v1-then-upstream']] as const) {
      const { comparison, row } = await run({ b1: { 'f.go': base }, h1: { 'f.go': base + v1 }, b2: { 'f.go': base + upstream }, h2: { 'f.go': base + n } })
      const r = row('f.go')
      expect(conflicts(r)).toMatchObject([{ resolution, v1: { lines: { length: 9 * 4 - 3 } }, upstream: { lines: { length: 12 * 4 - 3 } } }])
      expect(changed(r).every((line) => line.op === 'added' && line.origin === 'upstream' && line.conflict === 0)).toBe(true)
      expect(comparison.summary).toMatchObject({ added: 12 * 4, addedFromUpstream: 12 * 4, removed: 0 })
    }
  })

  it('a hand-written line inside a conflict is new, and upstream’s lines around it are not', async () => {
    const { row } = await run({
      b1: { 'f.txt': base },
      h1: { 'f.txt': edit(base, { 5: 'A5\n' }) },
      b2: { 'f.txt': edit(base, { 5: 'U5a\nU5b\nU5c\n' }) },
      h2: { 'f.txt': edit(base, { 5: 'U5a\nmine\nU5c\n' }) },
    })
    expect(changed(row('f.txt')).map((line) => [line.op, line.text, line.op === 'added' && line.origin])).toEqual([
      ['removed', 'A5\n', false],
      ['added', 'U5a\n', 'upstream'],
      ['added', 'mine\n', 'new'],
      ['added', 'U5c\n', 'upstream'],
    ])
    expect(counts(row('f.txt'))).toEqual([3, 2, 1])
  })

  it('in a merged file, a line is numbered in B2 only when it stands in B2 alone', async () => {
    const { row } = await run({
      b1: { 'f.txt': base },
      h1: { 'f.txt': edit(base, { 2: 'A2\n' }) },
      b2: { 'f.txt': edit(base, { 10: 'U10\n' }) },
      h2: { 'f.txt': edit(base, { 2: 'V2\n', 10: 'V10\n' }) },
    })
    expect(shown(row('f.txt'))).toEqual(['-h1:2 A2\n', '+h2:2 V2\n', '-b2:10 U10\n', '+h2:10 V10\n'])
    const context = delta(row('f.txt'))
    const lefts = context.kind === 'lines' ? context.hunks.flatMap((hunk) => hunk.lines).flatMap((line) => (line.op === 'context' ? [line.left.at] : [])) : []
    expect(new Set(lefts)).toEqual(new Set(['h1']))
  })

  it('equal edge lines are out of the conflict, so an edit just above or below them is not flagged and the conflict stays "kept V1"', async () => {
    const o = lines(8)
    const a = edit(o, { 3: 'same 3\n', 4: 'A4\n', 5: 'same 5\n' })
    const { row } = await run({
      b1: { 'f.txt': o },
      h1: { 'f.txt': a },
      b2: { 'f.txt': edit(o, { 3: 'same 3\n', 4: 'U4\n', 5: 'same 5\n' }) },
      h2: { 'f.txt': edit(a, { 2: 'V2 line 2\n', 6: 'V2 line 6\n' }) },
    })
    const r = row('f.txt')
    expect(r.status).toBe('conflict')
    expect(shown(r)).toEqual(['-h1:2 line 2\n', '+h2:2 V2 line 2\n', '-h1:6 line 6\n', '+h2:6 V2 line 6\n'])
    expect(changed(r).map((line) => line.conflict)).toEqual([null, null, null, null])
    const [item] = conflicts(r)
    expect(item).toMatchObject({
      resolution: 'kept-v1',
      v1: { start: 4, lines: ['A4\n'] },
      upstream: { start: 4, lines: ['U4\n'] },
      base: { start: 3, lines: ['line 3\n', 'line 4\n', 'line 5\n'] },
    })
    expect(changedLines(item.upstreamChange)).toEqual(['-b1:3 line 3\n', '-b1:4 line 4\n', '-b1:5 line 5\n', '+b2:3 same 3\n', '+b2:4 U4\n', '+b2:5 same 5\n'])
    expect(changedLines(item.v1Change)).toEqual(['-b1:3 line 3\n', '-b1:4 line 4\n', '-b1:5 line 5\n', '+h1:3 same 3\n', '+h1:4 A4\n', '+h1:5 same 5\n'])
  })

  describe('the edit budget', () => {
    const big = (tag: string) => Array.from({ length: 6500 }, (_, index) => `${tag} ${index}\n`).join('')

    it('the coarse label: a diff or a clean merge past the budget says so, still exact; a diff within it, or a merge that comes out identical, carries no label', async () => {
      const original = lines(9000)
      const rewritten = original.replace(/^line (\d+)$/gm, (line, n) => (n > 100 && n <= 4100 ? `v1 ${n}` : line))
      const { row, expected } = await run({
        b1: { 'gen.txt': 'seed\n', 'merged.txt': original, 'identical.txt': original, 'f.txt': base },
        h1: { 'gen.txt': big('old'), 'merged.txt': rewritten, 'identical.txt': rewritten, 'f.txt': edit(base, { 3: 'A3\n' }) },
        b2: { 'gen.txt': 'seed\n', 'merged.txt': edit(original, { 2: 'U2\n' }), 'identical.txt': edit(original, { 2: 'U2\n' }), 'f.txt': base },
        h2: { 'gen.txt': big('new'), 'merged.txt': edit(rewritten, { 2: 'U2\n', 5000: 'V2\n' }), 'identical.txt': edit(rewritten, { 2: 'U2\n' }), 'f.txt': edit(base, { 3: 'B3\n' }) },
      })
      const gen = row('gen.txt')
      expect(gen.status).toBe('changed')
      expect(labels(gen)).toEqual(['coarse'])
      expect(counts(gen)).toEqual([6500, 0, 6500])
      const d = delta(gen)
      expect(d.kind === 'lines' && d.hunks.length).toBe(1)
      expect(expected('gen.txt')).toBe(big('old'))

      const merged = row('merged.txt')
      expect(merged.status).toBe('changed')
      expect(labels(merged)).toEqual(['coarse'])
      expect(shown(merged)).toEqual(['-h1:5000 line 5000\n', '+h2:5000 V2\n'])

      expect(row('identical.txt')).toMatchObject({ status: 'identical', by: 'merge' })
      expect(labels(row('identical.txt'))).toEqual([])
      expect(labels(row('f.txt'))).toEqual([])
    })

    it('a merge whose first diff passes the budget: labelled coarse, a conflict, and E is still V1’s text there', async () => {
      const rewritten = big('v1')
      const { row, expected } = await run({
        b1: { 'gen.txt': lines(10) },
        h1: { 'gen.txt': rewritten },
        b2: { 'gen.txt': edit(lines(10), { 2: 'U2\n' }) },
        h2: { 'gen.txt': edit(rewritten, { 100: 'V2\n' }) },
      })
      const r = row('gen.txt')
      expect(r.status).toBe('conflict')
      expect(labels(r)).toEqual(['coarse'])
      expect(shown(r)).toEqual(['-h1:100 v1 99\n', '+h2:100 V2\n'])
      expect(expected('gen.txt')).toBe(rewritten)
      expect(conflicts(r)).toHaveLength(1)
    })
  })
})

describe('files that have no lines to show', () => {
  const merged = { b1: { 'f.txt': base }, h1: { 'f.txt': edit(base, { 3: 'A3\n' }) }, b2: { 'f.txt': edit(base, { 3: 'U3\n' }) } }

  it.each([
    ['a binary file', { bytes: new Uint8Array([0, 1, 2]) }, { kind: 'binary' }, [], { kind: 'binary' }],
    ['a submodule', { submodule: '3'.repeat(40) }, { kind: 'submodule', from: null, to: '3'.repeat(40) }, ['file -> submodule'], { kind: 'submodule', commit: '3'.repeat(40) }],
  ])('V2 replaces a conflicted text file with %s: still a conflict, the item says what V2 holds, and no line is numbered', async (_, file, kind, label, v2) => {
    const { row } = await run({ ...merged, h2: { 'f.txt': file } })
    const r = row('f.txt')
    expect(r.status).toBe('conflict')
    expect(delta(r)).toEqual(kind)
    expect(labels(r)).toEqual(label)
    expect(conflicts(r)).toMatchObject([{ scope: 'lines', v1: { lines: ['A3\n'] }, upstream: { lines: ['U3\n'] }, v2, v2Change: kind, resolution: 'other' }])
  })

  it('a submodule that V1 and upstream moved to different commits is a file-level conflict settled from the entries alone', async () => {
    const sub = (digit: string) => ({ sub: { submodule: digit.repeat(40) } })
    const kept = await run({ b1: sub('1'), h1: sub('2'), b2: sub('3'), h2: sub('2') })
    expect(kept.row('sub')).toMatchObject({
      status: 'conflict',
      delta: { kind: 'none' },
      conflicts: [
        {
          scope: 'file',
          sides: { v1: 'modified', upstream: 'modified' },
          resolution: 'kept-v1',
          v1: { kind: 'submodule', commit: '2'.repeat(40) },
          base: { kind: 'submodule', commit: '1'.repeat(40) },
          upstream: { kind: 'submodule', commit: '3'.repeat(40) },
          upstreamChange: { kind: 'submodule', from: '1'.repeat(40), to: '3'.repeat(40) },
        },
      ],
    })
    expect(labels(kept.row('sub'))).toEqual(['submodule -> submodule'])
    expect(kept.sources.log.blobCalls).toBe(0)

    const moved = await run({ b1: sub('1'), h1: sub('2'), b2: sub('3'), h2: sub('4') })
    expect(moved.row('sub')).toMatchObject({ status: 'conflict', delta: { kind: 'submodule', from: '2'.repeat(40), to: '4'.repeat(40) }, conflicts: [{ resolution: 'other' }] })
  })

  it('an empty file added by V2, or a file V1 had emptied removed by V2: changed, with the label carrying the whole change', async () => {
    const { row } = await run({ b1: { 'f.txt': 'x\n', k: 'k' }, h1: { 'f.txt': '', k: 'k1' }, b2: { 'f.txt': 'x\n', k: 'k' }, h2: { k: 'k1', 'empty.txt': '' } })
    expect(row('empty.txt')).toMatchObject({ status: 'changed', delta: { kind: 'none' }, labels: [{ kind: 'added' }] })
    expect(row('f.txt')).toMatchObject({ status: 'changed', delta: { kind: 'none' }, labels: [{ kind: 'removed' }] })
  })

  it('V2 turns a symlink into a file with the target as its content: the labels carry it, and no blob is read', async () => {
    const link = { l: { text: 'target', mode: 0o120000 }, k: 'k' }
    const { row, sources } = await run({ b1: link, h1: { ...link, k: 'k1' }, b2: link, h2: { l: 'target', k: 'k1' } })
    expect(row('l').status).toBe('changed')
    expect(labels(row('l'))).toEqual(['only-new', 'mode 120000 -> 100644', 'symlink -> file'])
    expect(delta(row('l'))).toEqual({ kind: 'none' })
    expect(sources.log.blobCalls).toBe(0)
  })
})
