/// The unchanged lines a diff leaves out, and those a reader opened. Pure.
///
/// A diff's hunks are slices of one list: the file's every line, in the
/// order and with the references the row in full gives them. Where each
/// slice starts follows from the right side's numbers, which count in one
/// file (the new head); the left side's may count in two. The lines left
/// out are all unchanged, so each stands for one right number, and the
/// right file's length (`rightEnd`) says how many there are below:
///
///   line 1 ... [above] hunk 0 [gap 1] hunk 1 ... hunk n [below] ... line rightEnd

import type { Delta, DiffLine, Hunk, Row } from '../../core/types.ts'
import type { FullRowView } from '../types.ts'
import type { DiffPart, Opened } from './rows.ts'
import { LINES_PER_PRESS } from './text.ts'

type LinesDelta = Extract<Delta, { kind: 'lines' }>

function rightLine(line: DiffLine): number | null {
  return line.op === 'removed' ? null : line.right.line
}

function firstRight(hunk: Hunk): number | null {
  for (const line of hunk.lines) {
    const right = rightLine(line)
    if (right !== null) return right
  }
  return null
}

function lastRight(hunk: Hunk): number | null {
  for (let at = hunk.lines.length - 1; at >= 0; at--) {
    const right = rightLine(hunk.lines[at])
    if (right !== null) return right
  }
  return null
}

/// How many lines a diff leaves out at each place.
interface Ends {
  readonly above: number
  /// Between hunk i - 1 and hunk i, at i; null at 0, and where a side has no right number.
  readonly gaps: readonly (number | null)[]
  readonly below: number
}

function endsOf({ hunks, rightEnd }: LinesDelta): Ends {
  const top = firstRight(hunks[0])
  const gaps = hunks.map((hunk, index) => {
    const before = index === 0 ? null : lastRight(hunks[index - 1])
    const after = firstRight(hunk)
    return before === null || after === null ? null : after - before - 1
  })
  // A last hunk without a right line has removed the whole right file.
  const bottom = lastRight(hunks[hunks.length - 1]) ?? rightEnd
  return { above: top === null ? 0 : top - 1, gaps, below: rightEnd - bottom }
}

/// Where each hunk starts in the row in full; null when a gap has no count.
/// The row in full is of the comparison the hunks are of, so it holds them there.
function startsOf(hunks: readonly Hunk[], ends: Ends): number[] | null {
  const starts: number[] = []
  let at = ends.above
  for (const [index, hunk] of hunks.entries()) {
    const gap = index === 0 ? 0 : ends.gaps[index]
    if (gap === null) return null
    at += gap
    starts.push(at)
    at += hunk.lines.length
  }
  return starts
}

/// The lines of one diff in the row in full, from the row the session gives.
export function fullLinesOf(full: FullRowView | undefined, part: DiffPart): readonly DiffLine[] | null {
  if (full?.state !== 'ready' || full.row === null) return null
  const delta = deltaOf(full.row, part)
  return delta?.kind === 'lines' && delta.hunks.length === 1 ? delta.hunks[0].lines : null
}

function deltaOf(row: Row, part: DiffPart) {
  if (part === 'delta') return row.status === 'changed' || row.status === 'conflict' ? row.delta : null
  return row.status === 'not-compared' ? (row.fallbacks.find((fallback) => fallback.from === part)?.delta ?? null) : null
}

/// A place where lines are left out, as the diff draws it.
export interface Fold {
  readonly place: 'above' | 'gap' | 'below'
  /// The hunk after a gap.
  readonly hunk: number
  /// Lines still left out there; null for a plain mark.
  readonly left: number | null
  /// Opened, and waiting for the row in full.
  readonly waiting: boolean
  /// What showing `LINES_PER_PRESS` more opens: at an end, while more than
  /// that are left out. Null elsewhere.
  readonly more: Opened | null
  /// What showing all of them opens; null for a plain mark that opens nothing.
  readonly all: Opened | null
}

/// A place of a diff by its name: the same for its fold and for the lines opened there.
export function placeOf(place: Fold['place'], hunk: number): string {
  return `${place} ${hunk}`
}

/// What a diff draws, in order. Lines opened at a place come after its fold
/// above the first hunk, and before it below the last.
export type Segment =
  | { readonly kind: 'hunk'; readonly index: number }
  | { readonly kind: 'lines'; readonly place: string; readonly from: number; readonly lines: readonly DiffLine[] }
  | { readonly kind: 'fold'; readonly fold: Fold }

/// What a diff draws, and whether it has the row in full to draw opened lines
/// from. Without it nothing opened is drawn, and a press asks for it.
export interface Cut {
  readonly segments: readonly Segment[]
  readonly held: boolean
}

/// `delta` with `open` opened, taking the lines from `fullLines`, the row in full's.
export function cutOf(delta: LinesDelta, open: Opened, fullLines: readonly DiffLine[] | null): Cut {
  const { hunks } = delta
  const ends = endsOf(delta)
  const starts = fullLines === null ? null : startsOf(hunks, ends)
  const full = starts === null ? null : fullLines
  const segments: Segment[] = []
  const lines = (place: string, from: number, count: number): void => {
    if (full !== null && count > 0) segments.push({ kind: 'lines', place, from, lines: full.slice(from, from + count) })
  }
  const fold = (fold: Fold): void => {
    if (fold.left !== 0) segments.push({ kind: 'fold', fold })
  }

  const step = (left: number, more: Opened): Opened | null => (left > LINES_PER_PRESS ? more : null)
  const above = full === null ? 0 : Math.min(open.above, ends.above)
  fold({
    place: 'above',
    hunk: 0,
    left: ends.above - above,
    waiting: open.above > above,
    more: step(ends.above - above, { ...open, above: above + LINES_PER_PRESS }),
    all: { ...open, above: ends.above },
  })
  lines(placeOf('above', 0), ends.above - above, above)
  for (const [index, gap] of ends.gaps.entries()) {
    if (index > 0) {
      const opened = open.gaps.includes(index)
      if (gap !== null && gap > 0 && opened && starts !== null) lines(placeOf('gap', index), starts[index] - gap, gap)
      else if (gap === null || gap <= 0) segments.push({ kind: 'fold', fold: plainGap(index) })
      else fold({ place: 'gap', hunk: index, left: gap, waiting: opened, more: null, all: opened ? open : { ...open, gaps: [...open.gaps, index] } })
    }
    segments.push({ kind: 'hunk', index })
  }
  const end = starts === null ? 0 : starts[starts.length - 1] + hunks[hunks.length - 1].lines.length
  const below = full === null ? 0 : Math.min(open.below, ends.below)
  lines(placeOf('below', hunks.length - 1), end, below)
  fold({
    place: 'below',
    hunk: hunks.length - 1,
    left: ends.below - below,
    waiting: open.below > below,
    more: step(ends.below - below, { ...open, below: below + LINES_PER_PRESS }),
    all: { ...open, below: ends.below },
  })
  return { segments, held: full !== null }
}

/// The mark between two hunks where nothing can be opened.
export function plainGap(hunk: number): Fold {
  return { place: 'gap', hunk, left: null, waiting: false, more: null, all: null }
}
