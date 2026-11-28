import { lineChanges } from './diff.ts'

/// One line of the expected head E, with the 0-based index it has in H1's
/// file, in B2's file, or in both.
export type ELine =
  | { readonly text: string; readonly h1: number; readonly b2?: number }
  | { readonly text: string; readonly h1?: undefined; readonly b2: number }

/// A group of base lines that V1 and upstream changed in different ways.
/// Every range is half-open and 0-based.
export interface MergeConflict {
  /// Where V1's text for the conflict stands in E.
  readonly eStart: number
  readonly eEnd: number
  /// The base lines of the whole group, in O.
  readonly o: readonly [number, number]
  /// Each side's lines once the lines equal in A and U at both edges are taken out.
  readonly a: readonly [number, number]
  readonly u: readonly [number, number]
  /// Each side's lines for the whole group, edge lines included.
  readonly aWhole: readonly [number, number]
  readonly uWhole: readonly [number, number]
}

/// The expected head of one file and the places where it holds V1's text against upstream's.
export interface Merge {
  readonly lines: ELine[]
  /// In file order. At least one line of E separates two conflicts.
  readonly conflicts: MergeConflict[]
  /// True when either of the two diffs passed the edit budget.
  readonly coarse: boolean
}

/// diff3 over lines: V1's change O -> A carried onto upstream's file U.
/// Changes that overlap or touch in O form a group. A group changed by one
/// side takes that side. A group changed by both takes V1's lines, and is a
/// conflict unless the two sides agree once their equal edge lines are set aside.
export function merge3(o: readonly string[], a: readonly string[], u: readonly string[]): Merge {
  const toA = lineChanges(o, a)
  const toU = lineChanges(o, u)
  const changes = [
    ...toA.changes.map((change) => ({ ...change, side: 'a' as const })),
    ...toU.changes.map((change) => ({ ...change, side: 'u' as const })),
  ].sort((x, y) => x.o0 - y.o0 || x.o1 - y.o1)

  const lines: ELine[] = []
  const conflicts: MergeConflict[] = []
  let at = 0
  // Index in A, and in U, minus index in O, for the base lines that follow the groups placed so far.
  let aShift = 0
  let uShift = 0
  const keepBaseUntil = (end: number) => {
    for (; at < end; at++) lines.push({ text: o[at], h1: at + aShift, b2: at + uShift })
  }

  for (let first = 0; first < changes.length; ) {
    const from = changes[first].o0
    let to = changes[first].o1
    let next = first + 1
    while (next < changes.length && changes[next].o0 <= to) to = Math.max(to, changes[next++].o1)

    keepBaseUntil(from)
    const a0 = from + aShift
    const u0 = from + uShift
    let byA = false
    let byU = false
    for (const change of changes.slice(first, next)) {
      const grown = change.x1 - change.x0 - (change.o1 - change.o0)
      if (change.side === 'a') {
        aShift += grown
        byA = true
      } else {
        uShift += grown
        byU = true
      }
    }
    const a1 = to + aShift
    const u1 = to + uShift
    at = to
    first = next

    if (!byU) {
      for (let k = a0; k < a1; k++) lines.push({ text: a[k], h1: k })
    } else if (!byA) {
      for (let k = u0; k < u1; k++) lines.push({ text: u[k], b2: k })
    } else {
      let head = 0
      while (a0 + head < a1 && u0 + head < u1 && a[a0 + head] === u[u0 + head]) head++
      let tail = 0
      while (a1 - tail > a0 + head && u1 - tail > u0 + head && a[a1 - tail - 1] === u[u1 - tail - 1]) tail++

      for (let k = 0; k < head; k++) lines.push({ text: a[a0 + k], h1: a0 + k, b2: u0 + k })
      if (a0 + head < a1 - tail || u0 + head < u1 - tail) {
        const eStart = lines.length
        for (let k = a0 + head; k < a1 - tail; k++) lines.push({ text: a[k], h1: k })
        conflicts.push({
          eStart,
          eEnd: lines.length,
          o: [from, to],
          a: [a0 + head, a1 - tail],
          u: [u0 + head, u1 - tail],
          aWhole: [a0, a1],
          uWhole: [u0, u1],
        })
      }
      for (let k = tail; k > 0; k--) lines.push({ text: a[a1 - k], h1: a1 - k, b2: u1 - k })
    }
  }
  keepBaseUntil(o.length)
  return { lines, conflicts, coarse: toA.coarse || toU.coarse }
}
