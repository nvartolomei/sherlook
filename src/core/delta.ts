import { lineChanges } from './diff.ts'
import type { Change } from './diff.ts'
import { withoutEnding } from './lines.ts'
import type { CommitRole, Delta, DiffLine, Hunk, LineRef } from './types.ts'

/// Lines of context drawn before and after the changed lines of a hunk.
export const CONTEXT_LINES = 3

/// The lines of one side of a diff, each with its place in a real file.
export interface LineSide {
  readonly lines: readonly string[]
  ref(index: number): LineRef
}

/// Lines that stand in the file at `at`, the first of them at 0-based index `first` of that file.
export function fileLines(lines: readonly string[], at: CommitRole, first = 0): LineSide {
  return { lines, ref: (index) => ({ at, line: first + index + 1 }) }
}

/// What the lines of one run carry beyond their text. Only a row's own delta is marked.
export interface RunMarks {
  /// The first conflict the run touches.
  readonly conflict: number | null
  /// Whether the added line at this index of the right side is upstream's text.
  upstream(rightIndex: number): boolean
}

const UNMARKED: RunMarks = { conflict: null, upstream: () => false }

/// Collects whether any diff of a row passed the edit budget.
export interface BudgetNote {
  coarse: boolean
}

/// A line diff of two sides, and which lines of the right side it keeps.
export interface SideDiff {
  readonly delta: Delta
  keeps(rightIndex: number): boolean
}

/// The line diff of two sides, drawn as a `Delta` with `context` lines around each change.
export function diffSides(
  left: LineSide,
  right: LineSide,
  note: BudgetNote,
  context = CONTEXT_LINES,
  marks?: (run: number) => RunMarks,
): SideDiff {
  const { changes, coarse } = lineChanges(left.lines, right.lines)
  if (coarse) note.coarse = true
  return { delta: deltaOfRuns(left, right, changes, context, marks), keeps: (index) => !inRuns(changes, index) }
}

function inRuns(runs: readonly Change[], rightIndex: number): boolean {
  let low = 0
  let high = runs.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (runs[middle].x1 <= rightIndex) low = middle + 1
    else high = middle
  }
  return low < runs.length && runs[low].x0 <= rightIndex
}

/// Draws the runs of a line diff as hunks with `context` unchanged lines
/// before and after their changes. Runs fewer than `2 * context + 1` lines
/// apart share a hunk, so with `Infinity` the one hunk holds every line of
/// both sides. Within a run, removed line i and added line i that differ only
/// in their line ending are marked. Every `Delta` of kind 'lines' is built here.
export function deltaOfRuns(
  left: LineSide,
  right: LineSide,
  runs: readonly Change[],
  context = CONTEXT_LINES,
  marks: (run: number) => RunMarks = () => UNMARKED,
): Delta {
  if (runs.length === 0) return { kind: 'none' }
  const hunks: Hunk[] = []
  let added = 0
  let addedFromUpstream = 0
  let removed = 0

  for (let first = 0; first < runs.length; ) {
    let last = first
    while (last + 1 < runs.length && runs[last + 1].o0 - runs[last].o1 <= 2 * context) last++

    const lines: DiffLine[] = []
    let l = Math.max(0, runs[first].o0 - context)
    let r = runs[first].x0 - (runs[first].o0 - l)
    const contextUntil = (end: number) => {
      for (; l < end; l++, r++) lines.push({ op: 'context', text: left.lines[l], left: left.ref(l), right: right.ref(r) })
    }
    for (let k = first; k <= last; k++) {
      const run = runs[k]
      const mark = marks(k)
      const endingOnly = (i: number) => {
        if (i >= run.o1 - run.o0 || i >= run.x1 - run.x0) return false
        const before = left.lines[run.o0 + i]
        const after = right.lines[run.x0 + i]
        return before !== after && withoutEnding(before) === withoutEnding(after)
      }
      contextUntil(run.o0)
      for (; l < run.o1; l++) {
        lines.push({ op: 'removed', text: left.lines[l], left: left.ref(l), conflict: mark.conflict, endingOnly: endingOnly(l - run.o0) })
      }
      for (; r < run.x1; r++) {
        const origin = mark.conflict !== null && mark.upstream(r) ? 'upstream' : 'new'
        if (origin === 'upstream') addedFromUpstream++
        lines.push({ op: 'added', text: right.lines[r], right: right.ref(r), conflict: mark.conflict, endingOnly: endingOnly(r - run.x0), origin })
      }
      removed += run.o1 - run.o0
      added += run.x1 - run.x0
    }
    contextUntil(Math.min(left.lines.length, runs[last].o1 + context))
    hunks.push({ lines })
    first = last + 1
  }
  // `ref` counts on from the side's first line, so at -1 it names the line before an empty side.
  return { kind: 'lines', hunks, added, addedFromUpstream, removed, rightEnd: right.ref(right.lines.length - 1).line }
}
