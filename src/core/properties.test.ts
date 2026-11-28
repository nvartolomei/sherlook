/// What must hold of every comparison, as properties over generated cases:
/// the delta is exact, only the four trees decide it, no conflict is silent,
/// the counts add up, and line numbers are real. Every generator is seeded,
/// so a failure names a case that fails again.
import { diffArrays } from 'diff'
import { describe, expect, it } from 'vitest'
import { applyDelta, badAccounting, badLineRefs, changedLines, expectedText } from '../testing/check.ts'
import { createMemoryRepo, lines } from '../testing/repo.ts'
import type { Files, FileSpec, MemoryRepo } from '../testing/types.ts'
import { compare, CONTEXT_LINES, rowInFull } from './index.ts'
import type { CommitRole, CommitSha, CompareInput, Comparison, ConflictItem, Delta, DiffLine, RenameHints, Row, Slot } from './types.ts'

/// mulberry32.
function generator(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (count: number) => Math.floor(next() * count)
  return { below, chance: (p: number) => next() < p, pick: <T>(items: readonly T[]): T => items[below(items.length)] }
}
type Random = ReturnType<typeof generator>

const ROLES = ['b1', 'h1', 'b2', 'h2'] as const
type Commits = Record<CommitRole, CommitSha>
const noHints: RenameHints = { complete: true, previous: new Map() }
const split = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
const sameLines = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((line, index) => line === y[index])

const inputOf = (commits: Commits, renames: CompareInput['renames'] = { old: noHints, new: noHints, upstream: async () => noHints }): CompareInput => ({
  old: { base: commits.b1, head: commits.h1 },
  new: { base: commits.b2, head: commits.h2 },
  renames,
  limits: { maxBlobBytes: 1 << 22, exempt: new Set() },
})

async function comparisonOf(repo: MemoryRepo, commits: Commits, renames?: CompareInput['renames']): Promise<Comparison> {
  const outcome = await compare(inputOf(commits, renames), repo.sources())
  if (outcome.kind !== 'compared') throw new Error('refused')
  return outcome.comparison
}

const deltaOf = (row: Row): Delta | null => (row.status === 'changed' || row.status === 'conflict' ? row.delta : row.status === 'identical' ? { kind: 'none' } : null)
const conflictsOf = (row: Row): readonly ConflictItem[] => (row.status === 'conflict' ? row.conflicts : [])
const regionLines = (region: ConflictItem['v1']) => (region.kind === 'lines' ? region.lines : null)

/// A delta with one hunk of every line, cut back to what `compare` draws: an
/// unchanged line stays when a change is at most `CONTEXT_LINES` lines away,
/// and the lines that stay side by side make one hunk.
function cutToContext(delta: Delta): Delta {
  if (delta.kind !== 'lines') return delta
  const all = delta.hunks.flatMap((hunk) => hunk.lines)
  const changes = all.flatMap((line, index) => (line.op === 'context' ? [] : [index]))
  const stays = (index: number) => all[index].op !== 'context' || changes.some((change) => Math.abs(change - index) <= CONTEXT_LINES)
  const hunks: DiffLine[][] = []
  for (const [index, line] of all.entries()) {
    if (!stays(index)) continue
    if (index === 0 || !stays(index - 1)) hunks.push([])
    hunks[hunks.length - 1].push(line)
  }
  return { ...delta, hunks: hunks.map((lines) => ({ lines })) }
}

function cutRow(row: Row): Row {
  if (row.status === 'changed' || row.status === 'conflict') return { ...row, delta: cutToContext(row.delta) }
  if (row.status === 'not-compared') return { ...row, fallbacks: row.fallbacks.map((fallback) => ({ ...fallback, delta: cutToContext(fallback.delta) })) }
  return row
}

/// The left and right texts of a delta of one hunk, or null when it has another number of hunks.
function sidesOf(delta: Delta & { kind: 'lines' }): { left: string; right: string } | null {
  if (delta.hunks.length !== 1) return null
  const { lines } = delta.hunks[0]
  const side = (skipped: DiffLine['op']) => lines.flatMap((line) => (line.op === skipped ? [] : [line.text])).join('')
  return { left: side('added'), right: side('removed') }
}

/// What `rowInFull` must give for each row of `comparison`: the row again,
/// each delta of lines one hunk of both whole files, which cut back to three
/// lines of context is the row's delta, line numbers included. Returns how
/// many of those deltas hold lines that `compare` left out.
async function checkRowsInFull(repo: MemoryRepo, commits: Commits, comparison: Comparison, what: string, renames?: CompareInput['renames']): Promise<number> {
  const sources = repo.sources()
  const full: Row[] = []
  let widened = 0
  for (const row of comparison.rows) {
    const inFull = await rowInFull(inputOf(commits, renames), sources, row.key)
    if (inFull === null) throw new Error(`${what} ${row.path}: no row in full`)
    expect(cutRow(inFull), `${what} ${row.path}`).toEqual(row)
    const textAt = (at: CommitRole, path: string | null) => (path === null ? null : repo.textAt(commits[at], path)) ?? ''
    const right = textAt('h2', row.paths.new)
    const own = deltaOf(inFull)
    const deltas: { delta: Delta; left: () => string }[] =
      inFull.status === 'not-compared'
        ? inFull.fallbacks.map(({ from, delta }) => ({ delta, left: () => textAt(from, from === 'h1' ? row.paths.old : row.paths.upstream) }))
        : own === null ? [] : [{ delta: own, left: () => expectedText(right, deltaOf(row) ?? own) }]
    for (const { delta, left } of deltas) {
      if (delta.kind !== 'lines') continue
      expect(sidesOf(delta), `${what} ${row.path}: one hunk of both whole files`).toEqual({ left: left(), right })
      if (JSON.stringify(cutToContext(delta)) !== JSON.stringify(delta)) widened++
    }
    full.push(inFull)
  }
  expect(badLineRefs(repo, { ...comparison, rows: full }), what).toEqual([])
  return widened
}

// ---------------------------------------------------------------------------
// The merge, stated another way: diff3 by stable lines (Khanna, Kunal and
// Pierce). A base line matched on both sides is stable. The lines between two
// stable lines take the side that changed them, and V1's when both did. It
// shares only `diffArrays` with the core, which is the pinned part of E's definition.

function matchesOf(from: readonly string[], to: readonly string[]): number[] {
  const matched = from.map(() => -1)
  let o = 0
  let x = 0
  for (const part of diffArrays(from as string[], to as string[])) {
    if (part.removed) o += part.count
    else if (part.added) x += part.count
    else for (let k = 0; k < part.count; k++) matched[o++] = x++
  }
  return matched
}

function referenceMerge(o: readonly string[], a: readonly string[], u: readonly string[]): { lines: string[]; conflicts: number } {
  const inA = matchesOf(o, a)
  const inU = matchesOf(o, u)
  const merged: string[] = []
  let conflicts = 0
  let at = 0
  let aAt = 0
  let uAt = 0
  for (;;) {
    let stable = at
    while (stable < o.length && (inA[stable] < 0 || inU[stable] < 0)) stable++
    const base = o.slice(at, stable)
    const ours = a.slice(aAt, stable < o.length ? inA[stable] : a.length)
    const theirs = u.slice(uAt, stable < o.length ? inU[stable] : u.length)
    if (sameLines(ours, base)) merged.push(...theirs)
    else {
      merged.push(...ours)
      if (!sameLines(theirs, base) && !sameLines(ours, theirs)) conflicts++
    }
    if (stable === o.length) return { lines: merged, conflicts }
    merged.push(o[stable])
    at = stable + 1
    aAt = inA[stable] + 1
    uAt = inU[stable] + 1
  }
}

// ---------------------------------------------------------------------------
// Files with repeated lines, where the alignment is a choice.

function repeatedLines(random: Random, alphabet: number): string[] {
  return Array.from({ length: 4 + random.below(22) }, () => `${String.fromCharCode(97 + random.below(alphabet))}\n`)
}

function mutated(random: Random, file: readonly string[], tag: string): string[] {
  const out = [...file]
  for (let edits = 1 + random.below(3); edits > 0; edits--) {
    const at = random.below(out.length + 1)
    const fresh = Array.from({ length: 1 + random.below(2) }, () => (random.chance(0.5) ? `${tag}${random.below(4)}\n` : `${String.fromCharCode(97 + random.below(4))}\n`))
    const kind = random.below(3)
    if (kind === 0) out.splice(at, 0, ...fresh)
    else if (kind === 1) out.splice(at, 1 + random.below(2))
    else out.splice(at, 1 + random.below(2), ...fresh)
  }
  return out
}

/// Joins lines into a file's text, sometimes with CRLF on a line and sometimes without a final newline.
function textOf(random: Random, file: readonly string[]): string {
  const withEndings = file.map((line) => (random.chance(0.03) ? line.replace('\n', '\r\n') : line))
  const text = withEndings.join('')
  return random.chance(0.1) && text.endsWith('\n') ? text.slice(0, -1) : text
}

describe('for one generated file with repeated lines', () => {
  const random = generator(20261126)
  const cases = Array.from({ length: 700 }, (_, round) => {
    const o = repeatedLines(random, [3, 6, 26][round % 3])
    const texts = { o: textOf(random, o), a: textOf(random, mutated(random, o, 'A')), u: textOf(random, mutated(random, o, 'U')) }
    const merge = referenceMerge(split(texts.o), split(texts.a), split(texts.u))
    const e = merge.lines.join('')
    const pickNew = [
      () => e,
      () => textOf(random, mutated(random, merge.lines, 'N')),
      () => texts.a,
      () => texts.u,
      () => textOf(random, mutated(random, split(texts.a), 'N')),
      () => textOf(random, repeatedLines(random, 4)),
      () => null,
    ]
    const n = random.pick(pickNew)()
    return { round, ...texts, n, e, conflicts: merge.conflicts }
  })

  /// The comparison of one case and its only row. No version touched the file in a few cases; those have no row.
  async function run(c: (typeof cases)[number]) {
    const repo = createMemoryRepo()
    const tree = (text: string | null): Files => (text === null ? {} : { 'f.txt': text })
    const commits: Commits = { b1: repo.add(tree(c.o)), h1: repo.add(tree(c.a)), b2: repo.add(tree(c.u)), h2: repo.add(tree(c.n)) }
    const comparison = await comparisonOf(repo, commits)
    if (comparison.rows.length === 0) expect(c.a === c.o && c.n === c.u, `round ${c.round}: an untouched file`).toBe(true)
    return { repo, commits, comparison, rows: comparison.rows }
  }

  it('the hunks shown turn the stated E into H2’s file byte for byte, and back; a row with no changed lines has E equal to it', async () => {
    let withLines = 0
    for (const c of cases) {
      const { rows } = await run(c)
      const delta = rows.length === 0 ? ({ kind: 'none' } as const) : deltaOf(rows[0])
      if (delta === null) throw new Error(`round ${c.round}: not compared`)
      expect(delta.kind === 'lines' || delta.kind === 'none', `round ${c.round}`).toBe(true)
      expect(applyDelta(c.e, delta), `round ${c.round}: E + delta`).toBe(c.n ?? '')
      expect(expectedText(c.n ?? '', delta), `round ${c.round}: H2 - delta`).toBe(c.e)
      if (delta.kind === 'none') expect(c.n ?? '', `round ${c.round}: no changed lines`).toBe(c.e)
      else withLines++
    }
    expect(withLines).toBeGreaterThan(200)
  })

  it('a row is a conflict exactly when the merge has one, with one item for each; it is identical exactly when H2’s file is E', async () => {
    let conflictRows = 0
    for (const c of cases) {
      const { rows, comparison } = await run(c)
      expect(badAccounting(comparison), `round ${c.round}`).toEqual([])
      if (rows.length === 0) continue
      const [row] = rows
      expect(conflictsOf(row).length, `round ${c.round}: conflict items`).toBe(c.conflicts)
      expect(row.status === 'conflict', `round ${c.round}`).toBe(c.conflicts > 0)
      expect(row.status === 'identical', `round ${c.round}`).toBe(c.conflicts === 0 && c.n === c.e)
      if (c.conflicts > 0) conflictRows++
    }
    expect(conflictRows).toBeGreaterThan(150)
  })

  /// True when a run of changed lines inside the item's V2 range also
  /// removes a line of E that is not one of the conflict's own.
  const removesBeside = (delta: Delta | null, item: ConflictItem): boolean => {
    if (delta?.kind !== 'lines' || item.v1.kind !== 'lines' || item.v2.kind !== 'lines') return false
    const own = (line: { at: CommitRole; line: number }) => item.v1.kind === 'lines' && line.at === 'h1' && line.line >= item.v1.start && line.line < item.v1.start + item.v1.lines.length
    const [from, to] = [item.v2.start, item.v2.start + item.v2.lines.length]
    let right = 1
    for (const hunk of delta.hunks) {
      for (const line of hunk.lines) {
        if (line.op !== 'removed') right = line.right.line + 1
        else if (from <= right && right <= to && !own(line.left)) return true
      }
    }
    return false
  }

  it('each item holds V1’s text as E has it; "kept V1" means V2’s text there is V1’s, "took upstream" that it is upstream’s and nothing beside it was removed', async () => {
    const seen = { 'kept-v1': 0, 'took-upstream': 0, 'upstream-then-v1': 0, 'v1-then-upstream': 0, other: 0 }
    for (const c of cases) {
      const { rows } = await run(c)
      if (rows.length === 0) continue
      const [row] = rows
      const flagged = new Set<number>()
      const delta = deltaOf(row)
      if (delta?.kind === 'lines') for (const hunk of delta.hunks) for (const line of hunk.lines) if (line.op !== 'context' && line.conflict !== null) flagged.add(line.conflict)
      for (const [index, item] of conflictsOf(row).entries()) {
        seen[item.resolution]++
        expect(item.scope, `round ${c.round}`).toBe('lines')
        const v1 = regionLines(item.v1) ?? []
        const upstream = regionLines(item.upstream) ?? []
        expect(sameLines(v1, upstream), `round ${c.round}: the two sides of a conflict differ`).toBe(false)
        expect(c.e.includes(v1.join('')), `round ${c.round}: E holds V1's text`).toBe(true)
        if (c.n === null) expect(item.v2.kind, `round ${c.round}`).toBe('absent')
        else if (item.resolution === 'kept-v1') {
          expect(regionLines(item.v2), `round ${c.round}`).toEqual(v1)
          expect(flagged.has(index), `round ${c.round}`).toBe(false)
        } else if (item.resolution === 'took-upstream') {
          expect(regionLines(item.v2), `round ${c.round}`).toEqual(upstream)
          expect(removesBeside(delta, item), `round ${c.round}`).toBe(false)
        }
      }
    }
    expect(seen['kept-v1']).toBeGreaterThan(20)
    expect(seen['took-upstream']).toBeGreaterThan(5)
    expect(seen.other).toBeGreaterThan(20)
  })

  it('every number names that exact text in the file at the commit it names', async () => {
    for (const c of cases) {
      const { repo, comparison } = await run(c)
      expect(badLineRefs(repo, comparison), `round ${c.round}`).toEqual([])
    }
  })

  it('an added line is marked upstream’s only inside a conflict, and only if upstream’s text for that conflict holds the line', async () => {
    let marked = 0
    for (const c of cases) {
      const { rows } = await run(c)
      const delta = rows.length === 0 ? null : deltaOf(rows[0])
      if (delta?.kind !== 'lines') continue
      const items = conflictsOf(rows[0])
      for (const hunk of delta.hunks) {
        for (const line of hunk.lines) {
          if (line.op !== 'added' || line.origin !== 'upstream') continue
          marked++
          expect(line.conflict, `round ${c.round}`).not.toBeNull()
          expect(items.some((item) => regionLines(item.upstream)?.includes(line.text)), `round ${c.round}`).toBe(true)
        }
      }
    }
    expect(marked).toBeGreaterThan(50)
  })

  it('the row in full is the row with every line of E and H2 in one hunk: cut to three lines of context it is the row, and every number is real', async () => {
    let widened = 0
    for (const c of cases) {
      const { repo, commits, comparison } = await run(c)
      widened += await checkRowsInFull(repo, commits, comparison, `round ${c.round}`)
    }
    expect(widened).toBeGreaterThan(200)
  })

  it('a second run gives a deeply equal result', async () => {
    for (const c of cases.slice(0, 100)) {
      const first = await run(c)
      const second = await run(c)
      expect(second.comparison, `round ${c.round}`).toEqual(first.comparison)
    }
  })
})

describe('for one generated file, with one side left alone', () => {
  const random = generator(77)
  const cases = Array.from({ length: 300 }, (_, round) => {
    const o = repeatedLines(random, [3, 6, 26][round % 3])
    return { round, o: o.join(''), x: mutated(random, o, 'X').join(''), n: mutated(random, mutated(random, o, 'X'), 'N').join('') }
  })
  /// The changed lines of diff(from, to), straight from the pinned diff.
  const plainDiff = (from: string, to: string, left: CommitRole) => {
    const out: string[] = []
    let o = 0
    let x = 0
    for (const part of diffArrays(split(from), split(to))) {
      for (const line of part.value) {
        if (part.removed) out.push(`-${left}:${++o} ${line}`)
        else if (part.added) out.push(`+h2:${++x} ${line}`)
        else [o, x] = [o + 1, x + 1]
      }
    }
    return out
  }
  const shownFor = async (o: string, a: string, u: string, n: string) => {
    const repo = createMemoryRepo()
    const commits: Commits = { b1: repo.add({ 'f.txt': o }), h1: repo.add({ 'f.txt': a }), b2: repo.add({ 'f.txt': u }), h2: repo.add({ 'f.txt': n }) }
    const comparison = await comparisonOf(repo, commits)
    expect(badLineRefs(repo, comparison)).toEqual([])
    expect(comparison.rows.every((row) => row.status === 'identical' || row.status === 'changed')).toBe(true)
    return comparison.rows.flatMap((row) => changedLines(deltaOf(row) ?? { kind: 'none' }))
  }

  it('with U = O the delta is diff(H1, H2), numbered in H1; falsified by any other changed line', async () => {
    for (const c of cases) expect(await shownFor(c.o, c.x, c.o, c.n), `round ${c.round}`).toEqual(plainDiff(c.x, c.n, 'h1'))
  })

  it('with A = O the delta is diff(B2, H2), numbered in B2 where upstream changed the file; falsified by any other changed line', async () => {
    for (const c of cases) expect(await shownFor(c.o, c.o, c.x, c.n), `round ${c.round}`).toEqual(plainDiff(c.x, c.n, c.x === c.o ? 'h1' : 'b2'))
  })

  it('with A = U the delta is diff(H1, H2): both sides made the same change', async () => {
    for (const c of cases) expect(await shownFor(c.o, c.x, c.x, c.n), `round ${c.round}`).toEqual(plainDiff(c.x, c.n, 'h1'))
  })
})

// ---------------------------------------------------------------------------
// Files of unique lines, where E is known by construction: the base lines
// plus each side's edits, and V1's edit where both changed the same lines.

interface Site {
  start: number
  length: number
  kind: 'v1' | 'upstream' | 'same' | 'conflict'
  v1: string[]
  upstream: string[]
}

function constructed(random: Random, round: number) {
  const o = split(lines(20 + random.below(25)))
  const sites: Site[] = []
  for (let at = 2 + random.below(4); at + 2 < o.length; at += 3 + random.below(8)) {
    const kind = random.pick(['v1', 'upstream', 'same', 'conflict'] as const)
    const length = 1 + random.below(2)
    const fresh = (tag: string, count: number) => Array.from({ length: count }, (_, k) => `${tag} ${round}.${at}.${k}\n`)
    const v1 = kind === 'same' ? fresh('both', random.below(3)) : kind === 'conflict' ? fresh('v1', 1 + random.below(2)) : fresh('v1', random.below(3))
    sites.push({ start: at, length, kind, v1, upstream: kind === 'same' ? v1 : fresh('upstream', random.below(3)) })
    at += length
  }
  const build = (take: (site: Site) => string[] | null) => {
    const out: string[] = []
    let at = 0
    for (const site of sites) {
      out.push(...o.slice(at, site.start), ...(take(site) ?? o.slice(site.start, site.start + site.length)))
      at = site.start + site.length
    }
    return [...out, ...o.slice(at)]
  }
  const a = build((site) => (site.kind === 'upstream' ? null : site.v1))
  const u = build((site) => (site.kind === 'v1' ? null : site.upstream))
  const e = build((site) => (site.kind === 'upstream' ? site.upstream : site.v1))
  return { o, a, u, e, sites }
}

describe('for one generated file of unique lines', () => {
  const random = generator(4242)
  const cases = Array.from({ length: 300 }, (_, round) => {
    const made = constructed(random, round)
    const keepsE = random.chance(0.3)
    const n = [...made.e]
    if (!keepsE) for (let edits = 1 + random.below(3); edits > 0; edits--) n.splice(random.below(n.length), random.below(2), `v2 ${round}.${edits}\n`)
    return { round, ...made, n }
  })

  /// The only row of one case. Null in the few cases where no version touched the file.
  async function run(c: (typeof cases)[number], top = ''): Promise<Row | null> {
    const repo = createMemoryRepo()
    const file = (file: readonly string[]): Files => ({ 'f.txt': file.join('') })
    const commits: Commits = { b1: repo.add(file(c.o)), h1: repo.add(file(c.a)), b2: repo.add(file([top, ...c.u])), h2: repo.add(file([top, ...c.n])) }
    const comparison = await comparisonOf(repo, commits)
    expect(badLineRefs(repo, comparison), `round ${c.round}`).toEqual([])
    expect(badAccounting(comparison), `round ${c.round}`).toEqual([])
    if (comparison.rows.length === 0) expect(sameLines(c.a, c.o) && sameLines(c.n, c.u), `round ${c.round}: an untouched file`).toBe(true)
    return comparison.rows[0] ?? null
  }

  it('E is the base lines plus each side’s edits, with V1’s where both edited; falsified by a delta that undoes to anything else', async () => {
    for (const c of cases) {
      const row = await run(c)
      const delta = row === null ? ({ kind: 'none' } as const) : deltaOf(row)
      if (delta === null) throw new Error(`round ${c.round}: not compared`)
      expect(expectedText(c.n.join(''), delta), `round ${c.round}`).toBe(c.e.join(''))
      expect(applyDelta(c.e.join(''), delta), `round ${c.round}`).toBe(c.n.join(''))
    }
  })

  it('every place both sides edited differently is one item with V1’s lines, the base lines and upstream’s lines, each where its file has them', async () => {
    let items = 0
    for (const c of cases) {
      const row = await run(c)
      if (row === null) continue
      const wanted = c.sites.filter((site) => site.kind === 'conflict')
      const position = (file: readonly string[], text: readonly string[], site: Site) => (text.length > 0 ? file.indexOf(text[0]) : file.indexOf(c.o[site.start + site.length])) + 1
      expect(
        conflictsOf(row).map((item) => [item.scope, item.v1, item.base, item.upstream]),
        `round ${c.round}`,
      ).toEqual(
        wanted.map((site) => [
          'lines',
          { kind: 'lines', start: position(c.a, site.v1, site), lines: site.v1 },
          { kind: 'lines', start: site.start + 1, lines: c.o.slice(site.start, site.start + site.length) },
          { kind: 'lines', start: position(c.u, site.upstream, site), lines: site.upstream },
        ]),
      )
      expect(row.status === 'conflict', `round ${c.round}`).toBe(wanted.length > 0)
      if (wanted.length === 0) expect(row.status, `round ${c.round}`).toBe(sameLines(c.n, c.e) ? 'identical' : 'changed')
      if (sameLines(c.n, c.e)) expect(conflictsOf(row).every((item) => item.resolution === 'kept-v1'), `round ${c.round}`).toBe(true)
      items += wanted.length
    }
    expect(items).toBeGreaterThan(150)
  })

  it('fifty lines inserted upstream above every edit leave the changed lines, their H1 numbers and the conflicts’ V1 and base lines the same', async () => {
    const top = lines(50, 'inserted')
    const leftSide = (row: Row) => {
      const delta = deltaOf(row)
      const all = delta?.kind === 'lines' ? delta.hunks.flatMap((hunk) => hunk.lines) : []
      return all.flatMap((line) => {
        if (line.op === 'context') return []
        if (line.op === 'added') return [`+ ${line.conflict} ${line.origin} ${line.text}`]
        return [`-${line.left.at}:${line.left.at === 'h1' ? line.left.line : 'b2'} ${line.conflict} ${line.text}`]
      })
    }
    for (const c of cases) {
      const plain = await run(c)
      const shifted = await run(c, top)
      if (plain === null || shifted === null) {
        expect(shifted, `round ${c.round}`).toBe(plain)
        continue
      }
      expect(shifted.status, `round ${c.round}`).toBe(plain.status)
      expect(leftSide(shifted), `round ${c.round}`).toEqual(leftSide(plain))
      expect(conflictsOf(shifted).map((item) => [item.v1, item.base, item.resolution]), `round ${c.round}`).toEqual(conflictsOf(plain).map((item) => [item.v1, item.base, item.resolution]))
    }
  })
})

// ---------------------------------------------------------------------------
// Both sides added lines at one place of the base. The lines are mostly the
// few that code repeats, so the blocks often open and close alike, and alike
// with the lines beside them: a diff may cut them anywhere along those lines.

const COMMON = ['\n', '}\n', '{\n', 'return\n']

function block(random: Random, tag: string): string[] {
  return Array.from({ length: 1 + random.below(5) }, () => (random.chance(0.7) ? random.pick(COMMON) : `${tag} ${random.below(2)}\n`))
}

describe('for generated conflicts where both sides added lines at the same place', () => {
  const random = generator(5150)
  const cases = Array.from({ length: 800 }, (_, round) => {
    const o = Array.from({ length: random.below(6) }, () => random.pick(COMMON))
    const at = random.below(o.length + 1)
    const v1 = block(random, 'a')
    const other = block(random, 'u')
    const upstream = random.pick([other, [...other, ...other], [...v1, ...other], [...other, ...v1], [...v1, ...v1]])
    const order = random.pick(['upstream-then-v1', 'v1-then-upstream'] as const)
    const place = (middle: readonly string[]) => [...o.slice(0, at), ...middle, ...o.slice(at)].join('')
    const fresh = random.chance(0.5) ? random.pick(COMMON) : `n ${random.below(2)}\n`
    const mutation = { kind: random.pick(['change', 'drop', 'add'] as const), where: random.below(1000), fresh }
    return { round, o: place([]), a: place(v1), u: place(upstream), v1, upstream, order, n: place(order === 'upstream-then-v1' ? [...upstream, ...v1] : [...v1, ...upstream]), mutation }
  })
  type Case = (typeof cases)[number]

  const addedLines = (delta: Delta) => (delta.kind === 'lines' ? delta.hunks.flatMap((hunk) => hunk.lines).flatMap((line) => (line.op === 'added' ? [line] : [])) : [])
  const bothOrders = (v1: string[], upstream: string[]) => [[...upstream, ...v1], [...v1, ...upstream]]

  /// The case's conflict, when the merge found one and its two texts are the
  /// two blocks whole. A diff may instead cut a block in two around a base
  /// line it repeats and merge one piece cleanly: then V2 holds the two
  /// blocks, but not the conflict's two texts.
  async function conflictFor(c: Case, n: string) {
    const repo = createMemoryRepo()
    const commits: Commits = { b1: repo.add({ 'f.txt': c.o }), h1: repo.add({ 'f.txt': c.a }), b2: repo.add({ 'f.txt': c.u }), h2: repo.add({ 'f.txt': n }) }
    const comparison = await comparisonOf(repo, commits)
    expect(badAccounting(comparison), `round ${c.round}`).toEqual([])
    expect(badLineRefs(repo, comparison), `round ${c.round}`).toEqual([])
    const [row] = comparison.rows
    const items = conflictsOf(row)
    if (items.length !== 1) return null
    const [v1, upstream] = [items[0].v1Change, items[0].upstreamChange].map(addedLines)
    if (upstream.length !== c.upstream.length || v1.length !== c.v1.length) return null
    const whole = { v1: v1.map((line) => line.text), upstream: upstream.map((line) => line.text), at: (v1[0]?.right.line ?? 1) - 1 }
    return { item: items[0], delta: deltaOf(row), summary: comparison.summary, whole }
  }

  it('V2 holding upstream’s lines and V1’s one after the other is named by that order, and every added line is upstream’s; falsified by any other name or count', async () => {
    let conflicts = 0
    for (const c of cases) {
      const found = await conflictFor(c, c.n)
      if (found === null) continue
      conflicts++
      const [upstreamFirst, v1First] = bothOrders(c.v1, c.upstream)
      const names = sameLines(upstreamFirst, v1First) ? ['upstream-then-v1', 'v1-then-upstream'] : [c.order]
      expect(names, `round ${c.round}`).toContain(found.item.resolution)
      expect(found.delta === null ? null : addedLines(found.delta).length, `round ${c.round}`).toBe(c.upstream.length)
      expect(found.summary.addedFromUpstream, `round ${c.round}`).toBe(c.upstream.length)
    }
    expect(conflicts).toBeGreaterThan(400)
  })

  it('one line of the conflict’s two whole texts in V2 changed, dropped or added makes it "other", unless that gives a text another resolution names', async () => {
    let conflicts = 0
    for (const c of cases) {
      const kept = await conflictFor(c, c.n)
      if (kept === null) continue
      const { v1, upstream, at } = kept.whole
      const [upstreamFirst, v1First] = bothOrders(v1, upstream)
      const both = c.order === 'upstream-then-v1' ? upstreamFirst : v1First
      const { kind, where, fresh } = c.mutation
      const changed = [...both]
      if (kind === 'change') changed.splice(where % both.length, 1, fresh)
      else if (kind === 'drop') changed.splice(where % both.length, 1)
      // Between two lines: a line added before or after both texts is beside the conflict.
      else changed.splice(1 + (where % (both.length - 1)), 0, fresh)
      if ([v1, upstream, upstreamFirst, v1First].some((text) => sameLines(text, changed))) continue
      const e = split(c.a)
      const found = await conflictFor(c, [...e.slice(0, at), ...changed, ...e.slice(at + v1.length)].join(''))
      if (found === null) continue
      conflicts++
      expect(found.item.resolution, `round ${c.round}`).toBe('other')
    }
    expect(conflicts).toBeGreaterThan(300)
  })
})

// ---------------------------------------------------------------------------
// Whole trees: files of every kind, present or not, with rename hints.

const EXEC = 0o100755
const LINK = 0o120000

function fileStates(path: string): (FileSpec | null)[] {
  const base = lines(6, path)
  const one = base.replace(`${path} 2\n`, 'one\n')
  const two = base.replace(`${path} 5\n`, 'two\n')
  const binary = (n: number) => ({ bytes: new Uint8Array([0, 159, n]) })
  return [
    null,
    base,
    one,
    two,
    one.replace(`${path} 5\n`, 'two\n'),
    base.replace(`${path} 2\n`, 'other\n'),
    base.slice(0, -1),
    '',
    { text: base, mode: EXEC },
    { text: one, mode: EXEC },
    { text: 'target', mode: LINK },
    { text: 'elsewhere', mode: LINK },
    binary(1),
    binary(2),
    binary(3),
    { submodule: '1'.repeat(40) },
    { submodule: '2'.repeat(40) },
  ]
}

function generatedTrees(random: Random) {
  const paths = ['a.txt', 'b.txt', 'dir/c.txt', 'dir/sub/d.txt', 'e']
  const trees: Record<CommitRole, Record<string, FileSpec>> = { b1: {}, h1: {}, b2: {}, h2: {} }
  for (const path of paths) {
    const states = fileStates(path)
    const common = random.chance(0.7) ? states.slice(0, 7) : states
    const b1 = random.pick(common)
    const h1 = random.chance(0.5) ? b1 : random.pick(common)
    const b2 = random.chance(0.4) ? b1 : random.pick(common)
    const h2 = random.pick([h1, b2, random.pick(common), states[4]])
    for (const [role, state] of [['b1', b1], ['h1', h1], ['b2', b2], ['h2', h2]] as const) if (state !== null) trees[role][path] = state
  }
  // One name that is a file in some trees and a directory in others.
  for (const role of ROLES) {
    const kind = random.below(3)
    if (kind === 0) trees[role].p = `p ${random.below(2)}\n`
    if (kind === 1) trees[role]['p/q.txt'] = `q ${random.below(2)}\n`
  }
  const names = [...paths, 'p', 'p/q.txt']
  const hints = (): RenameHints => ({
    complete: random.chance(0.9),
    previous: new Map(Array.from({ length: random.below(3) }, () => [random.pick(names), random.pick(names)])),
  })
  return { trees, renames: { old: hints(), new: hints(), upstream: async (): Promise<RenameHints> => ({ complete: false, previous: new Map() }) } }
}

describe('for generated trees with files of every kind and rename hints', () => {
  const random = generator(99)
  const cases = Array.from({ length: 400 }, (_, round) => ({ round, ...generatedTrees(random) }))

  async function run(c: (typeof cases)[number]) {
    const repo = createMemoryRepo()
    const commits: Commits = { b1: repo.add(c.trees.b1), h1: repo.add(c.trees.h1), b2: repo.add(c.trees.b2), h2: repo.add(c.trees.h2) }
    return { repo, commits, comparison: await comparisonOf(repo, commits, c.renames) }
  }
  const fileAt = (repo: MemoryRepo, commit: CommitSha, path: string | null): Slot => {
    const entry = path === null ? null : repo.entryAt(commit, path)
    return entry !== null && entry.type !== 'tree' ? entry : null
  }
  const keyOf = (slot: Slot) => (slot === null ? 'absent' : `${slot.type} ${slot.mode} ${slot.oid}`)
  const regular = (slot: Slot) => slot !== null && slot.type === 'blob' && slot.mode !== LINK

  /// What a slot holds: text (an absent file is the empty text), or null for a binary file or a submodule.
  const textOfSlot = (repo: MemoryRepo, slot: Slot): string | null => {
    if (slot === null) return ''
    const bytes = slot.type === 'blob' ? repo.blob(slot.oid) : null
    if (bytes === null || bytes.includes(0)) return null
    return new TextDecoder().decode(bytes)
  }

  /// The entry merge, restated: which slot E is, or a merge of contents.
  function expectedOf(repo: MemoryRepo, row: Row): { text: string | null; id: string | null; conflict: boolean; unmergeable: boolean } {
    const { o, a, u } = row.slots
    const of = (slot: Slot) => ({ text: textOfSlot(repo, slot), id: slot === null ? null : slot.oid, conflict: false, unmergeable: false })
    if (keyOf(a) === keyOf(o)) return of(u)
    if (keyOf(u) === keyOf(o) || keyOf(a) === keyOf(u)) return of(a)
    if (!regular(o) || !regular(a) || !regular(u)) return { ...of(a), conflict: true }
    if (a?.oid === o?.oid) return of(u)
    if (u?.oid === o?.oid || a?.oid === u?.oid) return of(a)
    const [base, ours, theirs] = [o, a, u].map((slot) => textOfSlot(repo, slot))
    if (base === null || ours === null || theirs === null) return { text: null, id: null, conflict: false, unmergeable: true }
    const merge = referenceMerge(split(base), split(ours), split(theirs))
    return { text: merge.lines.join(''), id: null, conflict: merge.conflicts > 0, unmergeable: false }
  }

  it('every entry of every path a version changed is in exactly one row, and a row holds what the trees hold at the paths it names', async () => {
    for (const c of cases) {
      const { repo, commits, comparison } = await run(c)
      expect(badAccounting(comparison), `round ${c.round}`).toEqual([])
      const pathFor = (row: Row, role: CommitRole) => (role === 'h1' ? row.paths.old : role === 'h2' ? row.paths.new : row.paths.base)
      const slotFor = (row: Row, role: CommitRole) => row.slots[({ b1: 'o', h1: 'a', b2: 'u', h2: 'n' } as const)[role]]
      for (const row of comparison.rows) {
        for (const role of ROLES) expect(keyOf(slotFor(row, role)), `round ${c.round} ${row.path} ${role}`).toBe(keyOf(fileAt(repo, commits[role], pathFor(row, role))))
      }
      for (const path of new Set(ROLES.flatMap((role) => Object.keys(c.trees[role])))) {
        const slots = Object.fromEntries(ROLES.map((role) => [role, fileAt(repo, commits[role], path)]))
        if (keyOf(slots.b1) === keyOf(slots.h1) && keyOf(slots.b2) === keyOf(slots.h2)) continue
        for (const role of ROLES) {
          if (slots[role] === null) continue
          expect(comparison.rows.filter((row) => pathFor(row, role) === path).length, `round ${c.round} ${path} ${role}`).toBe(1)
        }
      }
    }
  })

  it('each row’s E is what the entry rules and the merge say, a conflict is flagged exactly where they find one, and only three-way binary changes are not compared', async () => {
    const seen = { identical: 0, changed: 0, conflict: 0, 'not-compared': 0, lines: 0, binary: 0, submodule: 0 }
    for (const c of cases) {
      const { repo, comparison } = await run(c)
      for (const row of comparison.rows) {
        const what = `round ${c.round} ${row.path}`
        const expected = expectedOf(repo, row)
        seen[row.status]++
        expect(row.status === 'not-compared', what).toBe(expected.unmergeable)
        if (row.status === 'not-compared') {
          expect(row.reason.kind, what).toBe('binary-both-changed')
          continue
        }
        expect(row.status === 'conflict', what).toBe(expected.conflict)
        const delta = deltaOf(row) ?? { kind: 'none' }
        const actual = textOfSlot(repo, row.slots.n)
        if (delta.kind === 'lines') {
          seen.lines++
          expect(expected.text, what).not.toBeNull()
          expect(applyDelta(expected.text ?? '', delta), what).toBe(actual)
          expect(expectedText(actual ?? '', delta), what).toBe(expected.text)
        } else if (delta.kind === 'none') {
          const sameBlob = expected.id !== null && expected.id === row.slots.n?.oid
          expect(sameBlob || (expected.text !== null && expected.text === actual), what).toBe(true)
        } else {
          seen[delta.kind]++
          const opaque = delta.kind === 'submodule' ? row.slots.n?.type === 'commit' || row.slots.a?.type === 'commit' || row.slots.u?.type === 'commit' : expected.text === null || actual === null
          expect(opaque, what).toBe(true)
        }
        if (row.status === 'identical') expect(delta.kind, what).toBe('none')
      }
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(10)
  })

  it('every number names that exact text in the file at the commit and path it names', async () => {
    for (const c of cases) {
      const { repo, comparison } = await run(c)
      expect(badLineRefs(repo, comparison), `round ${c.round}`).toEqual([])
    }
  })

  it('the row in full of every kind of row is the row with every line in one hunk, and its numbers are real', async () => {
    let widened = 0
    for (const c of cases) {
      const { repo, commits, comparison } = await run(c)
      widened += await checkRowsInFull(repo, commits, comparison, `round ${c.round}`, c.renames)
    }
    expect(widened).toBeGreaterThan(300)
  })

  it('commits with other messages, authors and parents over the same four trees give the same rows', async () => {
    for (const c of cases.slice(0, 100)) {
      const { repo, commits, comparison } = await run(c)
      const meta = { message: `squashed ${c.round}`, authorEmail: 'someone@example.com', parents: [commits.b1] }
      const other: Commits = { b1: repo.add(c.trees.b1, meta), h1: repo.add(c.trees.h1, meta), b2: repo.add(c.trees.b2, meta), h2: repo.add(c.trees.h2, meta) }
      const again = await comparisonOf(repo, other, c.renames)
      expect(again.rows, `round ${c.round}`).toEqual(comparison.rows)
      expect(again.summary, `round ${c.round}`).toEqual(comparison.summary)
    }
  })
})
