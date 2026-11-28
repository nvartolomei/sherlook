import { diffArrays } from 'diff'

/// The edit budget: the largest edit distance a line diff may have. It is a
/// count and never a timer, so the same input gives the same diff on every machine.
export const MAX_EDIT_DISTANCE = 6000

/// One changed block of a line diff: lines [o0, o1) of `from` are replaced by
/// lines [x0, x1) of `to`. Indexes are 0-based and the ranges half-open.
/// Blocks come in order and at least one common line separates two of them.
export interface Change {
  readonly o0: number
  readonly o1: number
  readonly x0: number
  readonly x1: number
}

/// What `lineChanges` returns.
export interface LineDiff {
  readonly changes: Change[]
  /// True when the edit distance is over the budget. `changes` is then the
  /// one block between the common ends: coarse, and still an exact diff.
  readonly coarse: boolean
}

/// The one line diff of the core: `diffArrays` of the installed `diff`
/// package, bounded by the edit budget. Every diff the core makes goes through
/// here, so this function and the package version define the expected head.
export function lineChanges(from: readonly string[], to: readonly string[]): LineDiff {
  // diffArrays searches the whole budget before it gives up, which takes
  // about a second. Where a lower bound on the distance already passes the
  // budget, its answer is known without the search.
  const overBudget = from.length + to.length > MAX_EDIT_DISTANCE && distanceAtLeast(from, to) > MAX_EDIT_DISTANCE
  const parts = overBudget
    ? undefined
    : diffArrays(from as string[], to as string[], { maxEditLength: MAX_EDIT_DISTANCE })
  if (parts === undefined) return { changes: betweenCommonEnds(from, to), coarse: true }

  const changes: Change[] = []
  let o = 0
  let x = 0
  let open: { o0: number; o1: number; x0: number; x1: number } | null = null
  for (const part of parts) {
    if (!part.added && !part.removed) {
      open = null
      o += part.count
      x += part.count
      continue
    }
    if (open === null) {
      open = { o0: o, o1: o, x0: x, x1: x }
      changes.push(open)
    }
    if (part.removed) open.o1 = o += part.count
    else open.x1 = x += part.count
  }
  return { changes, coarse: false }
}

/// A line that one side holds more often than the other is removed or added
/// that many times by any edit script.
function distanceAtLeast(from: readonly string[], to: readonly string[]): number {
  const surplus = new Map<string, number>()
  for (const line of from) surplus.set(line, (surplus.get(line) ?? 0) + 1)
  for (const line of to) surplus.set(line, (surplus.get(line) ?? 0) - 1)
  let distance = 0
  for (const count of surplus.values()) distance += Math.abs(count)
  return distance
}

function betweenCommonEnds(from: readonly string[], to: readonly string[]): Change[] {
  const shorter = Math.min(from.length, to.length)
  let head = 0
  while (head < shorter && from[head] === to[head]) head++
  let tail = 0
  while (tail < shorter - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++
  const block = { o0: head, o1: from.length - tail, x0: head, x1: to.length - tail }
  return block.o0 === block.o1 && block.x0 === block.x1 ? [] : [block]
}
