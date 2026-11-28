import type { AddedLine, CommitRole, Comparison, ConflictItem, ContextLine, Delta, DiffLine, LineRef, Region, Row } from '../core/types.ts'
import type { MemoryRepo } from './types.ts'

// Written apart from the core's `splitLines`, so the checks do not lean on the code they check.
const split = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

const standsOnTheRight = (line: DiffLine): line is ContextLine | AddedLine => line.op !== 'removed'

function linesOf(delta: Delta): readonly DiffLine[] {
  return delta.kind === 'lines' ? delta.hunks.flatMap((hunk) => hunk.lines) : []
}

/// Rebuilds E's text from H2's text and a delta, by undoing the hunks. The
/// delta is exact when the result equals the expected head. Throws when the hunks do
/// not fit `newText`, and for a delta that shows no lines.
export function expectedText(newText: string, delta: Delta): string {
  if (delta.kind === 'none') return newText
  if (delta.kind !== 'lines') throw new Error(`a ${delta.kind} delta has no lines to undo`)
  const next = split(newText)
  const expected: string[] = []
  let n = 0
  for (const hunk of delta.hunks) {
    const first = hunk.lines.find(standsOnTheRight)
    const start = first === undefined ? n : first.right.line - 1
    if (start < n) throw new Error(`hunks overlap at new line ${start + 1}`)
    while (n < start && n < next.length) expected.push(next[n++])
    for (const line of hunk.lines) {
      if (line.op === 'removed') {
        expected.push(line.text)
        continue
      }
      if (line.right.line !== n + 1 || next[n] !== line.text) throw new Error(`a hunk does not fit the new text at line ${n + 1}`)
      n++
      if (line.op === 'context') expected.push(line.text)
    }
  }
  while (n < next.length) expected.push(next[n++])
  return expected.join('')
}

/// The other way round: applies a delta's hunks to E's text and returns
/// what should be H2's text, byte for byte. Throws when a hunk does not fit `expected`.
export function applyDelta(expected: string, delta: Delta): string {
  if (delta.kind === 'none') return expected
  if (delta.kind !== 'lines') throw new Error(`a ${delta.kind} delta has no lines to apply`)
  const before = split(expected)
  const after: string[] = []
  let e = 0
  for (const hunk of delta.hunks) {
    const first = hunk.lines.find(standsOnTheRight)
    const start = first === undefined ? after.length : first.right.line - 1
    if (start < after.length) throw new Error(`hunks overlap at new line ${start + 1}`)
    while (after.length < start && e < before.length) after.push(before[e++])
    for (const line of hunk.lines) {
      if (line.op !== 'added') {
        if (before[e] !== line.text) throw new Error(`a hunk does not fit the expected text at line ${e + 1}`)
        e++
      }
      if (line.op !== 'removed') {
        if (line.right.line !== after.length + 1) throw new Error(`a hunk misnumbers new line ${after.length + 1}`)
        after.push(line.text)
      }
    }
  }
  while (e < before.length) after.push(before[e++])
  return after.join('')
}

/// The changed lines of a delta, written "-h1:3 text" and "+h2:3 text", each text with its terminator.
export function changedLines(delta: Delta): string[] {
  return linesOf(delta).flatMap((line) => {
    if (line.op === 'removed') return [`-${line.left.at}:${line.left.line} ${line.text}`]
    return line.op === 'added' ? [`+${line.right.at}:${line.right.line} ${line.text}`] : []
  })
}

/// Line numbers are real: every `LineRef` and every 'lines' `Region` in the result names lines
/// of `repo` with that exact text, at a commit that side may be numbered in; and a delta of
/// whole files ends its right side at the right file's last line.
export function badLineRefs(repo: MemoryRepo, comparison: Comparison): string[] {
  const bad: string[] = []
  const files = new Map<string, string[] | null>()
  const fileAt = (row: Row, at: CommitRole): string[] | null => {
    const path = at === 'h1' ? row.paths.old : at === 'h2' ? row.paths.new : at === 'b2' ? row.paths.upstream : row.paths.base
    if (path === null) return null
    const key = `${at}\u0000${path}`
    let file = files.get(key)
    if (file === undefined) {
      const text = repo.textAt(comparison.commits[at], path)
      file = text === null ? null : split(text)
      files.set(key, file)
    }
    return file
  }

  const checkRef = (row: Row, what: string, ref: LineRef, text: string, allowed: readonly CommitRole[]) => {
    if (!allowed.includes(ref.at)) bad.push(`${row.path} ${what}: a line numbered at ${ref.at}, not at ${allowed.join(' or ')}`)
    if (fileAt(row, ref.at)?.[ref.line - 1] !== text) bad.push(`${row.path} ${what}: ${ref.at}:${ref.line} is not ${JSON.stringify(text)}`)
  }
  const checkDelta = (row: Row, what: string, delta: Delta, left: readonly CommitRole[], right: CommitRole, whole = false) => {
    for (const line of linesOf(delta)) {
      if (line.op !== 'added') checkRef(row, what, line.left, line.text, left)
      if (line.op !== 'removed') checkRef(row, what, line.right, line.text, [right])
    }
    const length = fileAt(row, right)?.length ?? 0
    if (whole && delta.kind === 'lines' && delta.rightEnd !== length) {
      bad.push(`${row.path} ${what}: the right side ends at line ${delta.rightEnd}, its file at ${length}`)
    }
  }
  const checkRegion = (row: Row, what: string, region: Region, at: CommitRole) => {
    if (region.kind !== 'lines') return
    const file = fileAt(row, at)
    if (file === null || region.start < 1 || region.start > file.length + 1) {
      bad.push(`${row.path} ${what}: no line ${region.start} at ${at}`)
      return
    }
    for (const [index, text] of region.lines.entries()) {
      if (file[region.start - 1 + index] !== text) bad.push(`${row.path} ${what}: ${at}:${region.start + index} is not ${JSON.stringify(text)}`)
    }
  }

  for (const row of comparison.rows) {
    if (row.status === 'changed' || row.status === 'conflict') checkDelta(row, 'delta', row.delta, ['h1', 'b2'], 'h2', true)
    if (row.status === 'not-compared') {
      for (const fallback of row.fallbacks) checkDelta(row, `fallback from ${fallback.from}`, fallback.delta, [fallback.from], 'h2', true)
    }
    if (row.status === 'conflict') {
      for (const [index, item] of row.conflicts.entries()) {
        const what = `conflict ${index}`
        checkDelta(row, `${what} upstream change`, item.upstreamChange, ['b1'], 'b2')
        checkDelta(row, `${what} V1 change`, item.v1Change, ['b1'], 'h1')
        checkDelta(row, `${what} V2 change`, item.v2Change, ['b2'], 'h2')
        checkRegion(row, `${what} v1`, item.v1, 'h1')
        checkRegion(row, `${what} base`, item.base, 'b1')
        checkRegion(row, `${what} upstream`, item.upstream, 'b2')
        checkRegion(row, `${what} v2`, item.v2, 'h2')
      }
    }
  }
  return bad
}

/// Every row is accounted for: the counts sum to the number of rows, the header's numbers and
/// verdict follow from the rows, and each row carries what its status requires.
export function badAccounting(comparison: Comparison): string[] {
  const bad: string[] = []
  const { rows, summary } = comparison

  const statuses = ['identical', 'changed', 'conflict', 'not-compared'] as const
  for (const status of statuses) {
    const count = rows.filter((row) => row.status === status).length
    if (summary.counts[status] !== count) bad.push(`the header counts ${summary.counts[status]} ${status} rows; there are ${count}`)
  }
  const sum = statuses.reduce((total, status) => total + summary.counts[status], 0)
  if (summary.rows !== rows.length || sum !== rows.length) bad.push(`the counts sum to ${sum} and the header says ${summary.rows} rows; there are ${rows.length}`)

  const verdict = summary.counts.changed + summary.counts.conflict > 0 ? 'differs' : summary.counts['not-compared'] > 0 ? 'equal-where-compared' : 'equal'
  if (summary.verdict !== verdict) bad.push(`the verdict is ${summary.verdict}; the counts say ${verdict}`)

  const totals = { added: 0, addedFromUpstream: 0, removed: 0 }
  for (const row of rows) {
    if ((row.status !== 'changed' && row.status !== 'conflict') || row.delta.kind !== 'lines') continue
    totals.added += row.delta.added
    totals.addedFromUpstream += row.delta.addedFromUpstream
    totals.removed += row.delta.removed
  }
  for (const key of ['added', 'addedFromUpstream', 'removed'] as const) {
    if (summary[key] !== totals[key]) bad.push(`the header says ${summary[key]} ${key}; the rows sum to ${totals[key]}`)
  }

  if (new Set(rows.map((row) => row.key)).size !== rows.length) bad.push('two rows share a key')
  for (const [index, row] of rows.entries()) {
    const before = rows[index - 1]
    if (before !== undefined && (before.path > row.path || (before.path === row.path && before.key > row.key))) {
      bad.push(`${row.path}: rows are not sorted by path, then key`)
    }
    if (row.path !== (row.paths.new ?? row.paths.old ?? row.paths.base)) bad.push(`${row.path}: the printed path is not the row's path`)
    bad.push(...badRow(row).map((message) => `${row.path}: ${message}`))
  }
  return bad
}

function badRow(row: Row): string[] {
  const bad: string[] = []
  const has = (...kinds: string[]) => row.labels.some((label) => kinds.includes(label.kind))
  if (row.status === 'identical' && has('added', 'removed', 'mode', 'moved', 'coarse')) {
    bad.push('an identical row carries a label that states a change')
  }
  if (row.status === 'changed') {
    if (row.delta.kind === 'none' && !has('mode', 'file-kind', 'moved', 'added', 'removed')) bad.push('a changed row shows no change')
    bad.push(...badDelta(row.delta, 'delta', false))
  }
  if (row.status === 'conflict') {
    if (row.conflicts.length === 0) bad.push('a conflict row has no item')
    bad.push(...badDelta(row.delta, 'delta', true))
    const flagged = new Set(linesOf(row.delta).flatMap((line) => (line.op !== 'context' && line.conflict !== null ? [line.conflict] : [])))
    for (const [index, item] of row.conflicts.entries()) {
      const what = `conflict ${index}`
      if (item.resolution === 'kept-v1' && flagged.has(index)) bad.push(`${what} is kept-v1 and has changed lines`)
      if (!holdsResolution(item)) bad.push(`${what} is ${item.resolution} and V2's text there is not that`)
      bad.push(...badDelta(item.upstreamChange, `${what} upstream change`, false))
      bad.push(...badDelta(item.v1Change, `${what} V1 change`, false))
      bad.push(...badDelta(item.v2Change, `${what} V2 change`, false))
    }
    for (const index of flagged) if (index < 0 || index >= row.conflicts.length) bad.push(`a line names conflict ${index}, which the row does not have`)
  }
  if (row.status === 'not-compared') {
    if (row.reason.kind !== 'binary-both-changed' && row.reason.blobs.length === 0) bad.push(`not compared as ${row.reason.kind}, naming no blob`)
    for (const fallback of row.fallbacks) bad.push(...badDelta(fallback.delta, `fallback from ${fallback.from}`, false))
  }
  return bad
}

/// Whether V2's text, as the item gives it, is what its resolution names: V1's, upstream's,
/// or both, one after the other, with the edge lines the two share between them. Regions
/// that are not lines are not checked.
function holdsResolution(item: ConflictItem): boolean {
  const { v1, upstream, v2 } = item
  if (v1.kind !== 'lines' || upstream.kind !== 'lines' || v2.kind !== 'lines') return true
  const same = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((line, index) => line === y[index])
  const around = (head: readonly string[], tail: readonly string[]) =>
    v2.lines.length >= head.length + tail.length && same(v2.lines.slice(0, head.length), head) && same(v2.lines.slice(v2.lines.length - tail.length), tail)
  switch (item.resolution) {
    case 'kept-v1':
      return same(v2.lines, v1.lines)
    case 'took-upstream':
      return same(v2.lines, upstream.lines)
    case 'upstream-then-v1':
      return around(upstream.lines, v1.lines)
    case 'v1-then-upstream':
      return around(v1.lines, upstream.lines)
    case 'other':
      return true
  }
}

function badDelta(delta: Delta, what: string, mayBeMarked: boolean): string[] {
  if (delta.kind !== 'lines') return []
  const bad: string[] = []
  if (delta.hunks.length === 0) bad.push(`${what}: a line delta without a hunk`)
  for (const hunk of delta.hunks) {
    if (hunk.lines.every((line) => line.op === 'context')) bad.push(`${what}: a hunk without a changed line`)
    for (const [index, line] of hunk.lines.entries()) {
      if (line.op === 'removed' && hunk.lines[index - 1]?.op === 'added') bad.push(`${what}: a removed line follows an added one in its run`)
    }
  }
  const all = linesOf(delta)
  const last = new Map<string, number>()
  const inFileOrder = (side: 'left' | 'right', ref: LineRef) => {
    const key = `${side} ${ref.at}`
    if (ref.line <= (last.get(key) ?? 0)) bad.push(`${what}: ${ref.at}:${ref.line} is out of file order`)
    last.set(key, ref.line)
  }
  for (const line of all) {
    if (line.op !== 'added') inFileOrder('left', line.left)
    if (line.op !== 'removed') inFileOrder('right', line.right)
  }
  const added = all.filter((line) => line.op === 'added')
  const fromUpstream = added.filter((line) => line.origin === 'upstream').length
  const removed = all.filter((line) => line.op === 'removed').length
  if (delta.added !== added.length || delta.addedFromUpstream !== fromUpstream || delta.removed !== removed) {
    bad.push(`${what}: counts +${delta.added} (${delta.addedFromUpstream} upstream) -${delta.removed}; lines +${added.length} (${fromUpstream}) -${removed}`)
  }
  const marked = all.some((line) => line.op !== 'context' && (line.conflict !== null || (line.op === 'added' && line.origin === 'upstream')))
  if (marked && !mayBeMarked) bad.push(`${what}: marks outside a conflict row's own delta`)
  return bad
}
