import { CONTEXT_LINES, deltaOfRuns, diffSides, fileLines } from './delta.ts'
import type { BudgetNote, LineSide, RunMarks, SideDiff } from './delta.ts'
import { lineChanges } from './diff.ts'
import type { Change } from './diff.ts'
import { blobsNeeded, expectedShape, fileKind, sameSlot } from './entries.ts'
import type { NeededBlob, Plan, Shape } from './entries.ts'
import { splitLines } from './lines.ts'
import { merge3 } from './merge3.ts'
import type { ELine, MergeConflict } from './merge3.ts'
import type { RowIdentity } from './rows.ts'
import type {
  BlobAnswer,
  CommitRole,
  ConflictItem,
  Delta,
  Fallback,
  Limits,
  LineRef,
  ObjectId,
  Region,
  Row,
  RowLabel,
  Slot,
} from './types.ts'

type Content =
  | { readonly kind: 'absent' }
  | { readonly kind: 'lines'; readonly lines: readonly string[] }
  | { readonly kind: 'binary' }
  | { readonly kind: 'submodule'; readonly commit: ObjectId }
  | { readonly kind: 'unknown' }

interface Reading {
  read(slot: Slot): Content
  readonly note: BudgetNote
  /// Lines of context around the changes of the row's own delta and of its fallbacks.
  readonly context: number
}

type Compared =
  | { readonly status: 'identical'; readonly by: 'entry' | 'merge' }
  | { readonly status: 'changed'; readonly delta: Delta }
  | { readonly status: 'conflict'; readonly delta: Delta; readonly conflicts: readonly [ConflictItem, ...ConflictItem[]] }

type NotComparable = 'content-unknown' | 'binary-both-changed'

const NONE: Delta = { kind: 'none' }
const SAME: SideDiff = { delta: NONE, keeps: () => true }
const withoutLines = (delta: Delta): SideDiff => ({ delta, keeps: () => false })

type Resolution = ConflictItem['resolution']

/// One row of the comparison from its four entries and the blobs it asked
/// for: the expected head, its diff against the new head, the conflicts and
/// the status. The result is a function of those alone. `context` is what
/// the row's own delta and its fallbacks draw around each change; the diffs
/// inside its conflicts always draw `CONTEXT_LINES`.
export function computeRow(
  row: RowIdentity,
  plan: Plan,
  limits: Limits,
  blobs: ReadonlyMap<ObjectId, BlobAnswer>,
  context = CONTEXT_LINES,
): Row {
  const { a, u, n } = row.slots
  const shape = expectedShape(row.slots, plan)
  const needed = blobsNeeded(row.slots, plan)
  const note: BudgetNote = { coarse: false }
  // An identical row shows no diff, so how one was made is not said of it.
  const labels = (drawn: boolean): RowLabel[] => [
    ...row.labels,
    ...entryLabels(shape, n),
    ...(drawn && note.coarse ? [{ kind: 'coarse' } as const] : []),
  ]
  const common = (drawn = true) => ({ key: row.key, path: row.path, paths: row.paths, slots: row.slots, labels: labels(drawn) })

  const reading: Reading = { read: reader(needed, blobs), note, context }
  const compared = compareRow(row, plan, shape, reading)
  if (typeof compared !== 'string') return { ...common(compared.status !== 'identical'), ...compared }

  const fallbacks = ([['b2', u], ['h1', a]] as const).flatMap(([from, slot]): Fallback[] => {
    const diff = slotDiff(reading, slot, from, n, 'h2', reading.context)
    return diff === null ? [] : [{ from, delta: diff.delta }]
  })
  if (compared === 'binary-both-changed') {
    return { ...common(), status: 'not-compared', reason: { kind: 'binary-both-changed' }, fallbacks }
  }
  const large = needed.flatMap(({ at, entry }) => {
    const answer = blobs.get(entry.oid)
    return answer?.kind === 'too-large' ? [{ at, oid: entry.oid, size: answer.size }] : []
  })
  if (large.length > 0) {
    const reason = { kind: 'too-large' as const, blobs: large, limit: limits.maxBlobBytes }
    return { ...common(), status: 'not-compared', reason, fallbacks }
  }
  const unknown = needed.flatMap(({ at, entry }) => {
    const answer = blobs.get(entry.oid)
    if (answer === undefined) return [{ at, oid: entry.oid, why: 'failed' as const }]
    return answer.kind === 'unknown' ? [{ at, oid: entry.oid, why: answer.why }] : []
  })
  return { ...common(), status: 'not-compared', reason: { kind: 'content-unknown', blobs: unknown }, fallbacks }
}

/// A row reads only the blobs it asked for, so its result does not depend on
/// what other rows of the comparison fetched.
function reader(needed: readonly NeededBlob[], blobs: ReadonlyMap<ObjectId, BlobAnswer>): (slot: Slot) => Content {
  const asked = new Set(needed.map(({ entry }) => entry.oid))
  const split = new Map<ObjectId, readonly string[]>()
  return (slot) => {
    if (slot === null) return { kind: 'absent' }
    if (slot.type === 'commit') return { kind: 'submodule', commit: slot.oid }
    const answer = asked.has(slot.oid) ? blobs.get(slot.oid) : undefined
    if (answer === undefined || answer.kind === 'unknown' || answer.kind === 'too-large') return { kind: 'unknown' }
    if (answer.kind === 'binary') return { kind: 'binary' }
    let lines = split.get(slot.oid)
    if (lines === undefined) {
      lines = splitLines(answer.text)
      split.set(slot.oid, lines)
    }
    return { kind: 'lines', lines }
  }
}

function entryLabels(e: Shape | null, n: Slot): RowLabel[] {
  const labels: RowLabel[] = []
  if (e === null && n !== null) labels.push({ kind: 'added' })
  if (e !== null && n === null) labels.push({ kind: 'removed' })
  if (e?.type === 'blob' && n?.type === 'blob' && e.mode !== n.mode) labels.push({ kind: 'mode', from: e.mode, to: n.mode })
  const from = e === null ? null : fileKind(e)
  const to = n === null ? null : fileKind(n)
  if ([from, to].some((kind) => kind === 'symlink' || kind === 'submodule')) labels.push({ kind: 'file-kind', from, to })
  return labels
}

function compareRow(row: RowIdentity, plan: Plan, shape: Shape | null, reading: Reading): Compared | NotComparable {
  if (plan.kind === 'file-conflict') return fileConflict(row, plan, shape, reading)
  if (plan.kind === 'merge') return contentMerge(row, shape, reading)
  const diff = slotDiff(reading, plan.e, plan.from, row.slots.n, 'h2', reading.context)
  return diff === null ? 'content-unknown' : statusOf(row, shape, diff.delta, [], 'entry')
}

function statusOf(
  row: RowIdentity,
  shape: Shape | null,
  delta: Delta,
  conflicts: readonly ConflictItem[],
  by: 'entry' | 'merge',
): Compared {
  const [first, ...rest] = conflicts
  if (first !== undefined) return { status: 'conflict', delta, conflicts: [first, ...rest] }
  const { n } = row.slots
  const sameShape = shape === null || n === null ? shape === n : shape.type === n.type && shape.mode === n.mode
  const moved = row.labels.some((label) => label.kind === 'moved')
  return delta.kind === 'none' && sameShape && !moved ? { status: 'identical', by } : { status: 'changed', delta }
}

/// The difference between what two slots hold, numbered in the files at
/// `leftAt` and `rightAt`. Null when a content it has to read is unknown.
function slotDiff(
  reading: Reading,
  left: Slot,
  leftAt: CommitRole,
  right: Slot,
  rightAt: CommitRole,
  context = CONTEXT_LINES,
  marks?: (run: number) => RunMarks,
): SideDiff | null {
  if (left?.type === 'commit' || right?.type === 'commit') {
    const from = left?.type === 'commit' ? left.oid : null
    const to = right?.type === 'commit' ? right.oid : null
    return withoutLines(from === to ? NONE : { kind: 'submodule', from, to })
  }
  if (left !== null && right !== null && left.oid === right.oid) return SAME
  const before = reading.read(left)
  const after = reading.read(right)
  if (before.kind === 'unknown' || after.kind === 'unknown') return null
  const beforeLines = textOf(before)
  const afterLines = textOf(after)
  if (beforeLines === null || afterLines === null) return withoutLines({ kind: 'binary' })
  return diffSides(fileLines(beforeLines, leftAt), fileLines(afterLines, rightAt), reading.note, context, marks)
}

/// An absent file has no lines; a binary file or a submodule has no text at all.
function textOf(content: Content): readonly string[] | null {
  if (content.kind === 'lines') return content.lines
  return content.kind === 'absent' ? [] : null
}

function wholeRegion(content: Content): Region | null {
  if (content.kind === 'unknown') return null
  return content.kind === 'lines' ? { kind: 'lines', start: 1, lines: content.lines } : content
}

/// V1 and upstream changed the file in ways that lines cannot merge. E is
/// V1's entry, and the whole file is one conflict.
function fileConflict(
  row: RowIdentity,
  plan: Extract<Plan, { kind: 'file-conflict' }>,
  shape: Shape | null,
  reading: Reading,
): Compared | NotComparable {
  const { o, a, u, n } = row.slots
  // V2 took a side when H2 holds that side's entry where that side has it.
  const heldAt = (side: Slot, path: string | null) => sameSlot(side, n) && (n === null || path === row.paths.new)
  const [v1, base, upstream, v2] = [a, o, u, n].map((slot) => wholeRegion(reading.read(slot)))
  const upstreamChange = slotDiff(reading, o, 'b1', u, 'b2')
  const v1Change = slotDiff(reading, o, 'b1', a, 'h1')
  const v2Change = slotDiff(reading, u, 'b2', n, 'h2')
  if (v1 === null || base === null || upstream === null || v2 === null) return 'content-unknown'
  if (upstreamChange === null || v1Change === null || v2Change === null) return 'content-unknown'
  const own = slotDiff(reading, a, 'h1', n, 'h2', reading.context, () => ({ conflict: 0, upstream: v2Change.keeps }))
  if (own === null) return 'content-unknown'
  const item: ConflictItem = {
    scope: 'file',
    sides: plan.sides,
    v1,
    base,
    upstream,
    v2,
    upstreamChange: upstreamChange.delta,
    v1Change: v1Change.delta,
    v2Change: v2Change.delta,
    resolution: heldAt(a, row.paths.old) ? 'kept-v1' : heldAt(u, row.paths.upstream) ? 'took-upstream' : 'other',
  }
  return statusOf(row, shape, own.delta, [item], 'entry')
}

const originOf = (line: ELine): LineRef =>
  line.h1 !== undefined ? { at: 'h1', line: line.h1 + 1 } : { at: 'b2', line: line.b2 + 1 }

const rangeSide = (lines: readonly string[], at: CommitRole, [from, to]: readonly [number, number]): LineSide =>
  fileLines(lines.slice(from, to), at, from)

const rangeRegion = (lines: readonly string[], [from, to]: readonly [number, number]): Region => ({
  kind: 'lines',
  start: from + 1,
  lines: lines.slice(from, to),
})

/// Three regular files with three contents: E is the merge of their lines.
function contentMerge(row: RowIdentity, shape: Shape | null, reading: Reading): Compared | NotComparable {
  const { o, a, u, n } = row.slots
  const [base, v1, upstream, v2] = [o, a, u, n].map(reading.read)
  if (base.kind === 'unknown' || v1.kind === 'unknown' || upstream.kind === 'unknown' || v2.kind === 'unknown') {
    return 'content-unknown'
  }
  if (base.kind !== 'lines' || v1.kind !== 'lines' || upstream.kind !== 'lines') return 'binary-both-changed'
  const O = base.lines
  const A = v1.lines
  const U = upstream.lines
  const { note } = reading
  const merge = merge3(O, A, U)
  if (merge.coarse) note.coarse = true

  const itemOf = (conflict: MergeConflict, v2Region: Region, v2Change: Delta, resolution: ConflictItem['resolution']): ConflictItem => {
    const baseSide = rangeSide(O, 'b1', conflict.o)
    return {
      scope: 'lines',
      v1: rangeRegion(A, conflict.a),
      base: rangeRegion(O, conflict.o),
      upstream: rangeRegion(U, conflict.u),
      v2: v2Region,
      upstreamChange: diffSides(baseSide, rangeSide(U, 'b2', conflict.uWhole), note).delta,
      v1Change: diffSides(baseSide, rangeSide(A, 'h1', conflict.aWhole), note).delta,
      v2Change,
      resolution,
    }
  }

  if (v2.kind === 'binary' || v2.kind === 'submodule') {
    const delta: Delta = v2.kind === 'binary' ? { kind: 'binary' } : { kind: 'submodule', from: null, to: v2.commit }
    const conflicts = merge.conflicts.map((conflict) => itemOf(conflict, v2, delta, 'other'))
    return statusOf(row, shape, delta, conflicts, 'merge')
  }

  const N = v2.kind === 'lines' ? v2.lines : []
  const expected: LineSide = { lines: merge.lines.map((line) => line.text), ref: (index) => originOf(merge.lines[index]) }
  const { changes: runs, coarse } = lineChanges(expected.lines, N)
  if (coarse) note.coarse = true

  const touching: number[][] = runs.map(() => [])
  const placed = merge.conflicts.map((conflict, c) => {
    const head = conflict.a[0] - conflict.aWhole[0]
    const tail = conflict.aWhole[1] - conflict.a[1]
    const whole = [conflict.eStart - head, conflict.eEnd + tail] as const
    const window = windowOf(expected.lines, N, runs, whole)
    for (let k = window.runs[0]; k < window.runs[1]; k++) touching[k].push(c)
    const ours = expected.lines.slice(...whole)
    const theirs = U.slice(...conflict.uWhole)
    // In this order: when V1's text or upstream's is empty, keeping both is taking one.
    const texts: [Resolution, readonly string[]][] = [['kept-v1', ours]]
    if (v2.kind === 'lines') texts.push(['took-upstream', theirs], ['upstream-then-v1', [...theirs, ...ours]], ['v1-then-upstream', [...ours, ...theirs]])
    const held = texts.find(([, text]) => holds(expected.lines, N, window, whole, text))
    const at = window.n[0] + whole[0] - window.e[0]
    const range = held === undefined ? ([positionIn(runs, conflict.eStart, 'x0'), positionIn(runs, conflict.eEnd, 'x1')] as const) : ([at + head, at + held[1].length - tail] as const)
    const change = diffSides(rangeSide(U, 'b2', conflict.u), rangeSide(N, 'h2', range), note)
    return {
      item: itemOf(conflict, v2.kind === 'lines' ? rangeRegion(N, range) : v2, change.delta, held?.[0] ?? 'other'),
      isUpstream:
        held === undefined
          ? (index: number) => range[0] <= index && index < range[1] && change.keeps(index - range[0])
          : upstreamLines(N, runs.slice(...window.runs), theirs),
    }
  })

  const delta = deltaOfRuns(expected, fileLines(N, 'h2'), runs, reading.context, (k) => ({
    conflict: touching[k].length > 0 ? touching[k][0] : null,
    upstream: (index) => touching[k].some((c) => placed[c].isUpstream(index)),
  }))
  return statusOf(row, shape, delta, placed.map(({ item }) => item), 'merge')
}

/// Where position `e` of the left side of a diff stands on its right side.
/// A position in a run, or at either edge of one, takes that run's edge.
function positionIn(runs: readonly Change[], e: number, edge: 'x0' | 'x1'): number {
  let shift = 0
  for (const run of runs) {
    if (run.o0 > e) break
    if (run.o1 >= e) return run[edge]
    shift += run.x1 - run.x0 - (run.o1 - run.o0)
  }
  return e + shift
}

/// A range of E around a conflict, the range of N it stands for, and the
/// runs of E -> N between them, [first, last).
interface Window {
  readonly e: readonly [number, number]
  readonly n: readonly [number, number]
  readonly runs: readonly [number, number]
}

/// The lines around a conflict's whole text in E, [start, end), that every
/// line diff of E -> N treats alike. A run touches the text when it removes
/// one of its lines, or only adds lines, inside it or at either end. A diff
/// may place a run that only adds, or only removes, anywhere along lines that
/// repeat it, and two such runs side by side are one. The window holds every
/// run that touches the text, or that the diff could have placed so that it
/// touches the text or a run of the window.
function windowOf(e: readonly string[], n: readonly string[], runs: readonly Change[], [start, end]: readonly [number, number]): Window {
  const touches = (run: Change) => (run.o0 === run.o1 ? start <= run.o0 && run.o0 <= end : run.o0 < end && start < run.o1)
  let first = 0
  for (let high = runs.length; first < high; ) {
    const middle = (first + high) >> 1
    if (runs[middle].o1 < start) first = middle + 1
    else high = middle
  }
  if (first < runs.length && runs[first].o1 === start && !touches(runs[first])) first++
  let last = first
  while (last < runs.length && touches(runs[last])) last++
  let lo = first < last ? Math.min(start, runs[first].o0) : start
  let hi = first < last ? Math.max(end, runs[last - 1].o1) : end

  // Next to a run of the window a run joins it; next to the text, one that removes lines does not touch it.
  let span: Change | null = null
  for (let k = first - 1; k >= 0; k--) {
    span = span === null ? runs[k] : joined(e, n, runs[k], span, 1)
    if (span === null) break
    const joins = span.o0 === span.o1 || (first < last && runs[first].o0 === lo)
    if (!slides(e, n, span, lo - span.o1 + (joins ? 0 : 1))) continue
    lo = runs[k].o0
    first = k
    span = null
  }
  span = null
  for (let k = last; k < runs.length; k++) {
    span = span === null ? runs[k] : joined(e, n, runs[k], span, -1)
    if (span === null) break
    const joins = span.o0 === span.o1 || (first < last && runs[last - 1].o1 === hi)
    if (!slides(e, n, span, hi - span.o0 - (joins ? 0 : 1))) continue
    hi = runs[k].o1
    last = k + 1
    span = null
  }
  // Between two runs, N's index is E's plus the last run's shift.
  const shift = (k: number) => (k > 0 ? runs[k - 1].x1 - runs[k - 1].o1 : 0)
  return { e: [lo, hi], n: [lo + shift(first), hi + shift(last)], runs: [first, last] }
}

/// What a run does when it does one thing only.
const onlyOf = (run: Change) => (run.o0 === run.o1 ? 'adds' : run.x0 === run.x1 ? 'removes' : null)

/// `run` moved next to `span`, ahead (1) or back (-1), and the two made one
/// run. Null when the diff does not allow it: both must only add, or only remove.
function joined(e: readonly string[], n: readonly string[], run: Change, span: Change, toward: 1 | -1): Change | null {
  if (onlyOf(run) === null || onlyOf(run) !== onlyOf(span)) return null
  const by = toward === 1 ? span.o0 - run.o1 : span.o1 - run.o0
  if (!slides(e, n, run, by)) return null
  const d = Math.abs(by)
  return toward === 1 ? { o0: run.o0 + d, o1: span.o1, x0: run.x0 + d, x1: span.x1 } : { o0: span.o0, o1: run.o1 - d, x0: span.x0, x1: run.x1 - d }
}

/// Whether the diff gives the same files with `run` moved `by` lines, ahead
/// when positive: the run only adds or only removes lines, and each line it
/// moves over repeats the one at its other end. A run that does both cannot
/// move in a minimal diff, whose runs never begin or end with a line they keep.
function slides(e: readonly string[], n: readonly string[], run: Change, by: number): boolean {
  const only = onlyOf(run)
  if (only === null) return false
  const [lines, from, to] = only === 'adds' ? [n, run.x0, run.x1] : [e, run.o0, run.o1]
  for (let k = 0; k < Math.abs(by); k++) {
    if (by > 0 ? lines[from + k] !== lines[to + k] : lines[to - 1 - k] !== lines[from - 1 - k]) return false
  }
  return true
}

/// Whether N holds `text` in place of the conflict's whole text in E,
/// `whole`, and changes nothing else in the window. One text is compared, so
/// where the diff cut it does not matter.
function holds(e: readonly string[], n: readonly string[], window: Window, [start, end]: readonly [number, number], text: readonly string[]): boolean {
  const [lo, hi] = window.e
  const [from, to] = window.n
  if (to - from !== hi - lo - (end - start) + text.length) return false
  const wanted = [...e.slice(lo, start), ...text, ...e.slice(end, hi)]
  return wanted.every((line, k) => n[from + k] === line)
}

/// Which lines added by `runs` are upstream's, where V2 holds upstream's
/// whole text `theirs`: of each text, as many as `theirs` holds, the first
/// in file order. The count does not depend on where the diff cut.
function upstreamLines(n: readonly string[], runs: readonly Change[], theirs: readonly string[]): (index: number) => boolean {
  const left = new Map<string, number>()
  for (const line of theirs) left.set(line, (left.get(line) ?? 0) + 1)
  const marked = new Set<number>()
  for (const run of runs) {
    for (let index = run.x0; index < run.x1; index++) {
      const count = left.get(n[index]) ?? 0
      if (count === 0) continue
      left.set(n[index], count - 1)
      marked.add(index)
    }
  }
  return (index) => marked.has(index)
}
