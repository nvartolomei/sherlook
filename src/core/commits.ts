import { lineChanges } from './diff.ts'
import { splitLines, withoutEnding } from './lines.ts'
import type { CommitInfo, CommitPairing, MessageLine } from './types.ts'

/// Pairs the commits of two versions for the commit list. Two commits can
/// pair only when they have the same author email and author date; a null is
/// a value like any other. Where several commits share that key, the choice
/// is made in passes over the new commits in their order, each taking the
/// first unused old commit that qualifies: first one with the same SHA, then
/// one with the same message lines, then one with the same tree, then any.
/// Among the pairs, those outside the longest run that keeps the old order
/// are reordered, and one whose message lines changed carries their line
/// diff. The result lists the new commits in their order, then the dropped
/// ones in the old order. It never affects the delta.
export function pairCommits(old: readonly CommitInfo[], next: readonly CommitInfo[]): CommitPairing[] {
  const keyOf = (commit: CommitInfo) => JSON.stringify([commit.authorEmail, commit.authorDate])
  const oldLines = old.map((commit) => messageLines(commit.message))
  const nextLines = next.map((commit) => messageLines(commit.message))
  const sameLines = (at: number, index: number) => sameList(oldLines[at], nextLines[index])

  const unused = new Map<string, number[]>()
  for (const [at, commit] of old.entries()) {
    const key = keyOf(commit)
    const sharing = unused.get(key)
    if (sharing) sharing.push(at)
    else unused.set(key, [at])
  }
  const partner: (number | null)[] = next.map(() => null)
  const passes: ((at: number, index: number) => boolean)[] = [
    (at, index) => old[at].sha === next[index].sha,
    sameLines,
    (at, index) => old[at].tree === next[index].tree,
    () => true,
  ]
  for (const qualifies of passes) {
    for (const [index, commit] of next.entries()) {
      if (partner[index] !== null) continue
      const sharing = unused.get(keyOf(commit)) ?? []
      const found = sharing.findIndex((at) => qualifies(at, index))
      if (found >= 0) [partner[index]] = sharing.splice(found, 1)
    }
  }

  const inOrder = longestRisingRun(partner)
  const paired = new Set<number>()
  const pairings: CommitPairing[] = next.map((commit, index) => {
    const at = partner[index]
    if (at === null) return { kind: 'added', new: commit }
    paired.add(at)
    const diff = sameLines(at, index) ? [] : messageDiff(oldLines[at], nextLines[index])
    return {
      kind: 'paired',
      old: old[at],
      new: commit,
      reworded: diff.length > 0,
      messageDiff: diff,
      reordered: !inOrder.has(index),
      sameTree: old[at].tree === commit.tree,
    }
  })
  for (const [index, commit] of old.entries()) if (!paired.has(index)) pairings.push({ kind: 'dropped', old: commit })
  return pairings
}

function sameList(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((line, index) => line === y[index])
}

/// The lines of a message without their terminators. A final newline ends
/// the last line and adds no empty one.
function messageLines(message: string): string[] {
  return splitLines(message).map(withoutEnding)
}

/// Every line of both messages in order: the old message is the `context`
/// and `removed` lines, the new one the `context` and `added` lines.
function messageDiff(from: readonly string[], to: readonly string[]): MessageLine[] {
  const lines: MessageLine[] = []
  let at = 0
  const contextUntil = (end: number) => {
    for (; at < end; at++) lines.push({ op: 'context', text: from[at] })
  }
  for (const change of lineChanges(from, to).changes) {
    contextUntil(change.o0)
    for (; at < change.o1; at++) lines.push({ op: 'removed', text: from[at] })
    for (let x = change.x0; x < change.x1; x++) lines.push({ op: 'added', text: to[x] })
  }
  contextUntil(from.length)
  return lines
}

/// The indexes of a longest subsequence of `values` that rises, nulls left
/// out. Patience sorting, so the choice among equally long runs is fixed.
function longestRisingRun(values: readonly (number | null)[]): Set<number> {
  const points = values.flatMap((value, index) => (value === null ? [] : [{ index, value }]))
  // ends[k] is the point that ends the rising run of length k + 1 with the smallest last value.
  const ends: number[] = []
  const before: number[] = []
  for (const [point, { value }] of points.entries()) {
    let low = 0
    let high = ends.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (points[ends[middle]].value < value) low = middle + 1
      else high = middle
    }
    before[point] = low > 0 ? ends[low - 1] : -1
    ends[low] = point
  }
  const run = new Set<number>()
  for (let point = ends.length > 0 ? ends[ends.length - 1] : -1; point >= 0; point = before[point]) run.add(points[point].index)
  return run
}
