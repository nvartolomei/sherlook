import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { CommitRole, CommitSha, Delta, DiffLine, Hunk, LineRef, Region, RowPaths } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { FullRowView } from '../types.ts'
import { RetryButton } from './FailureNotice.tsx'
import { GAP, SIGN, fileUrl, pathAt, roleLabel, splitEnding, unreachable } from './format.ts'
import type { Words } from './format.ts'
import { cutOf, fullLinesOf, placeOf, plainGap } from './opening.ts'
import type { Cut, Fold, Segment } from './opening.ts'
import type { DiffPart, Opened } from './rows.ts'
import { Spinner } from './Spinner.tsx'
import {
  NOT_LOADED,
  NO_FINAL_NEWLINE,
  SHOW_ALL,
  SHOW_MORE,
  commitText,
  conflictMark,
  deltaText,
  endControlLabel,
  endLinesText,
  endingText,
  foldText,
  gapText,
  longLinesText,
  newBaseLine,
  regionText,
  upstreamLine,
} from './text.ts'

/// The four commits of the comparison, by role.
export type Four = Readonly<Record<CommitRole, CommitSha>>

/// A delta, or the two sides of a conflict together, with more lines than
/// this is drawn folded until opened. Drawing costs about 16 ms per 1,000
/// lines in Chrome on a fast laptop and 65 ms on a CPU four times slower,
/// where at this size a click still answers within 50 ms.
export const LONG_LINES = 5000

const LEFT_ORDER: readonly CommitRole[] = ['h1', 'b1', 'b2', 'h2']
const RIGHT_ORDER: readonly CommitRole[] = ['h2', 'b2', 'h1', 'b1']

/// In a side's own diff, or with an old head that is the new base, H1 and
/// B2 are one commit: a number at either is a number in the same file,
/// named B2.
function sameCommitRole(role: CommitRole, four: Four): CommitRole {
  return role === 'h1' && four.h1 === four.b2 ? 'b2' : role
}

interface Column {
  /// The commit the column's heading names; null for a column without numbers.
  readonly role: CommitRole | null
  /// True when a number of the column is at another commit and so carries a mark.
  readonly marked: boolean
}

function columnOf(roles: ReadonlySet<CommitRole>, order: readonly CommitRole[]): Column {
  const role = order.find((candidate) => roles.has(candidate)) ?? null
  return { role, marked: roles.size > 1 }
}

interface Layout {
  readonly left: Column
  readonly right: Column
  readonly digits: number
  readonly conflicts: boolean
  readonly upstream: boolean
}

function layoutOf(lines: Iterable<DiffLine>, four: Four): Layout {
  const left = new Set<CommitRole>()
  const right = new Set<CommitRole>()
  let largest = 0
  let conflicts = false
  let upstream = false
  const see = (ref: LineRef, roles: Set<CommitRole>) => {
    roles.add(sameCommitRole(ref.at, four))
    if (ref.line > largest) largest = ref.line
  }
  for (const line of lines) {
    if (line.op !== 'added') see(line.left, left)
    if (line.op !== 'removed') see(line.right, right)
    if (line.op !== 'context' && line.conflict !== null) conflicts = true
    if (line.op === 'added' && line.origin === 'upstream') upstream = true
  }
  return {
    left: columnOf(left, LEFT_ORDER),
    right: columnOf(right, RIGHT_ORDER),
    digits: Math.max(2, String(largest).length),
    conflicts,
    upstream,
  }
}

function numberCell(ref: LineRef | null, column: Column, four: Four, words: Words): ReactNode {
  const other = ref !== null && column.role !== null && sameCommitRole(ref.at, four) !== column.role
  return (
    <>
      <span className="line-num">{ref === null ? '' : ref.line}</span>
      {column.marked ? (
        <span className="line-num-mark" title={other && ref.at === 'b2' ? newBaseLine(words) : undefined}>
          {other ? roleLabel(ref.at, words) : ''}
        </span>
      ) : null}
    </>
  )
}

/// The text of a line without its terminator, and the mark that says how it
/// ends when that matters: a line that differs only in its ending, or a last
/// line without a terminator.
function lineText(text: string, endingOnly: boolean): ReactNode {
  const { body, ending } = splitEnding(text)
  const mark = endingOnly ? endingText(ending) : ending === 'none' ? NO_FINAL_NEWLINE : null
  return (
    <>
      <span className="line-code">{body}</span>
      {mark === null ? null : <span className="line-ending">{mark}</span>}
    </>
  )
}

function diffLineRow(line: DiffLine, key: number, layout: Layout, four: Four, words: Words): ReactNode {
  const conflict = line.op === 'context' ? null : line.conflict
  const upstream = line.op === 'added' && line.origin === 'upstream'
  const classes = ['hunk-line', `line-${line.op}`]
  if (upstream) classes.push('line-upstream')
  if (conflict !== null) classes.push('line-conflict')
  return (
    <div key={key} className={classes.join(' ')} title={upstream ? upstreamLine(words) : undefined}>
      {numberCell(line.op === 'added' ? null : line.left, layout.left, four, words)}
      {numberCell(line.op === 'removed' ? null : line.right, layout.right, four, words)}
      {layout.conflicts ? (
        <span className="line-conflict-mark">{conflict === null ? '' : conflictMark(conflict)}</span>
      ) : null}
      <span className="line-sign">{SIGN[line.op]}</span>
      {lineText(line.text, line.op !== 'context' && line.endingOnly)}
    </div>
  )
}

function commitHead(role: CommitRole | null, pr: PullRef, four: Four, paths: RowPaths, words: Words): ReactNode {
  if (role === null) return null
  const sha = four[role]
  const path = pathAt(paths, role)
  const url = path === null ? null : fileUrl(pr.repo, sha, path)
  const text = commitText(role, sha, words)
  return url === null ? (
    <span className="hunks-commit">{text}</span>
  ) : (
    <a className="hunks-commit ext-link" href={url} target="_blank" rel="noreferrer">
      {text}
    </a>
  )
}

function numberWidth(digits: number): CSSProperties {
  return { '--line-num-width': `${digits}ch` } as CSSProperties
}

function LongToggle(props: { open: boolean; lines: number; onToggle: () => void }): ReactNode {
  return (
    <span className="long-fold">
      {longLinesText(props.open, props.lines)}{' '}
      <button type="button" className="long-toggle" aria-expanded={props.open} onClick={props.onToggle}>
        {foldText(props.open)}
      </button>
    </span>
  )
}

function foldWords(fold: Fold, left: number): string {
  return fold.place === 'gap' ? gapText(left) : endLinesText(fold.place, left)
}

/// A place where the diff leaves lines out, drawn as quietly as the gap mark:
/// a plain mark; between two hunks, one control that shows them all; at an
/// end, how many there are, with a control that shows 20 more and one that
/// shows all. While it waits for the row in full it spins; once that failed
/// it says so beside Retry.
function FoldLine(props: {
  fold: Fold
  full: FullRowView | undefined
  onPress: (open: Opened) => void
  onRetry: () => void
}): ReactNode {
  const { fold, full, onPress } = props
  const { all, more, left } = fold
  if (all === null || left === null) return <div className="hunk-gap">{GAP}</div>
  const words = foldWords(fold, left)
  const place = placeOf(fold.place, fold.hunk)
  if (fold.waiting && full?.state === 'failed') {
    return (
      <div className="hunk-gap" data-place={place} data-waiting>
        {words} <span className="error">{NOT_LOADED}</span> <RetryButton onRetry={props.onRetry} />
      </div>
    )
  }
  const busy = fold.waiting && full?.state === 'loading'
  const press = (open: Opened) => (busy ? undefined : () => onPress(open))
  if (fold.place === 'gap') {
    return (
      <button
        type="button"
        className="hunk-gap fold-open"
        data-place={place}
        data-waiting={fold.waiting || undefined}
        aria-busy={busy || undefined}
        onClick={press(all)}
      >
        {busy ? <Spinner /> : null}
        {words}
      </button>
    )
  }
  const end = fold.place
  const control = (open: Opened, which: 'more' | 'all', text: string) => (
    <>
      <span aria-hidden="true"> · </span>
      <button type="button" className="fold-step" aria-label={endControlLabel(which, end, left)} onClick={press(open)}>
        {text}
      </button>
    </>
  )
  return (
    <div className="hunk-gap fold-end" data-place={place} data-waiting={fold.waiting || undefined} aria-busy={busy || undefined}>
      {busy ? <Spinner /> : null}
      {words}
      {more === null ? null : control(more, 'more', SHOW_MORE)}
      {control(all, 'all', SHOW_ALL)}
    </div>
  )
}

/// The hunks with a plain mark between each two.
function plainCut(hunks: readonly Hunk[]): Cut {
  const segments = hunks.flatMap((_, index): Segment[] => {
    const hunk: Segment = { kind: 'hunk', index }
    return index === 0 ? [hunk] : [{ kind: 'fold', fold: plainGap(index) }, hunk]
  })
  return { segments, held: false }
}

function* linesOf(hunks: readonly Hunk[]): Iterable<DiffLine> {
  for (const hunk of hunks) yield* hunk.lines
}

function segmentKey(segment: Segment): string {
  switch (segment.kind) {
    case 'hunk':
      return `hunk ${segment.index}`
    case 'lines':
      return `lines ${segment.place}`
    case 'fold':
      return placeOf(segment.fold.place, segment.fold.hunk)
    default:
      return unreachable(segment, '')
  }
}

/// What a diff that opens the lines it leaves out is given: a file's own
/// diff and a fallback's. `onOpen` keeps what is open and, when `load`,
/// asks for the row in full.
export interface Opening {
  readonly part: DiffPart
  readonly open: Opened
  /// The row's entry in `OtherView.full`.
  readonly full: FullRowView | undefined
  readonly onOpen: (part: DiffPart, open: Opened, load: boolean) => void
  readonly onRetry: () => void
}

/// A delta drawn as lines with two number columns. Every number is its
/// line's own `LineRef`; the headings name the commits the columns count in.
export interface HunksProps {
  readonly pr: PullRef
  readonly four: Four
  readonly paths: RowPaths
  readonly delta: Delta
  /// The nouns of the comparison `four` belongs to.
  readonly words: Words
  /// Absent where the gaps stay plain marks: the small diffs of a conflict panel.
  readonly opening?: Opening
}

function sameOpening(a: Opening | undefined, b: Opening | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.part === b.part && a.open === b.open && a.full === b.full && a.onOpen === b.onOpen && a.onRetry === b.onRetry
}

function sameHunksProps(a: HunksProps, b: HunksProps): boolean {
  const same = a.pr === b.pr && a.four === b.four && a.paths === b.paths && a.delta === b.delta && a.words === b.words
  return same && sameOpening(a.opening, b.opening)
}

export const Hunks = memo(function Hunks({ pr, four, paths, delta, words, opening }: HunksProps): ReactNode {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // Where the lines began on the page at the last press. A press adds lines
  // only below that; until they are drawn, what grows above it (the columns,
  // the legend) scrolls the window by as much, so that nothing from there
  // down moves on screen.
  const pressed = useRef<number | null>(null)
  const linesTop = (): number | null => {
    const lines = box.current
    return lines === null ? null : lines.getBoundingClientRect().top + window.scrollY
  }
  useLayoutEffect(() => {
    const top = linesTop()
    if (pressed.current === null || top === null) return
    if (top !== pressed.current) window.scrollBy(0, top - pressed.current)
    pressed.current = box.current?.querySelector('[data-waiting]') ? top : null
  })
  if (delta.kind !== 'lines') return <div className="delta-note dim">{deltaText(delta, words)}</div>

  const count = delta.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
  const long = count > LONG_LINES
  const full = opening === undefined ? null : fullLinesOf(opening.full, opening.part)
  const cut = opening === undefined ? plainCut(delta.hunks) : cutOf(delta, opening.open, full)
  // Once the file is held its columns are set by all of it, so that a later press moves nothing above it.
  const layout = layoutOf(cut.held && full !== null ? full : linesOf(delta.hunks), four)
  const press = (open: Opened): void => {
    if (opening === undefined) return
    pressed.current = linesTop()
    opening.onOpen(opening.part, open, !cut.held && opening.full?.state !== 'loading')
  }
  const drawn = (segment: Segment): ReactNode => {
    const key = segmentKey(segment)
    if (segment.kind === 'fold') {
      return (
        <FoldLine
          key={key}
          fold={segment.fold}
          full={opening?.full}
          onPress={press}
          onRetry={opening?.onRetry ?? ignore}
        />
      )
    }
    const lines = segment.kind === 'hunk' ? delta.hunks[segment.index].lines : segment.lines
    return (
      <div key={key} className="hunk" data-place={segment.kind === 'lines' ? segment.place : undefined}>
        {lines.map((line, at) => diffLineRow(line, at, layout, four, words))}
      </div>
    )
  }
  return (
    <div className="hunks" style={numberWidth(layout.digits)}>
      <div className="hunks-head">
        {commitHead(layout.left.role, pr, four, paths, words)}
        {commitHead(layout.right.role, pr, four, paths, words)}
        {layout.left.marked ? (
          <span className="hunks-legend">
            <span className="line-num-mark">{roleLabel('b2', words)}</span> {newBaseLine(words)}
          </span>
        ) : null}
        {layout.upstream ? (
          <span className="hunks-legend">
            <span className="line-added line-upstream legend-sample">{SIGN.added}</span> {upstreamLine(words)}
          </span>
        ) : null}
        {long ? <LongToggle open={open} lines={count} onToggle={() => setOpen(!open)} /> : null}
      </div>
      {long && !open ? null : (
        <div className="hunks-lines" ref={box}>
          {cut.segments.map(drawn)}
        </div>
      )}
    </div>
  )
}, sameHunksProps)

const ignore = (): void => {}

function regionCount(region: Region): number {
  return region.kind === 'lines' ? region.lines.length : 0
}

/// One side's text in a conflict, numbered in the file at `at`; its lines
/// are left out while `folded`.
function regionColumn(region: Region, at: CommitRole, folded: boolean, pr: PullRef, four: Four, paths: RowPaths, words: Words): ReactNode {
  const note = regionText(region)
  if (region.kind !== 'lines' || note !== null) {
    return (
      <div className="hunks">
        <div className="hunks-head">{commitHead(at, pr, four, paths, words)}</div>
        <div className="delta-note dim">{note}</div>
      </div>
    )
  }

  const digits = Math.max(2, String(region.start + region.lines.length - 1).length)
  return (
    <div className="hunks" style={numberWidth(digits)}>
      <div className="hunks-head">{commitHead(at, pr, four, paths, words)}</div>
      {folded ? null : (
        <div className="hunks-lines">
          {region.lines.map((text, index) => (
            <div key={index} className="hunk-line line-context">
              <span className="line-num">{region.start + index}</span>
              <span className="line-sign">{SIGN.context}</span>
              {lineText(text, false)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/// A conflict's text before the rebase, V1's numbered in H1, beside its text
/// after, V2's numbered in H2, under `title`. The two columns are one block:
/// folded together when their lines together are more than `LONG_LINES`.
export interface RegionPairProps {
  readonly pr: PullRef
  readonly four: Four
  readonly paths: RowPaths
  readonly v1: Region
  readonly v2: Region
  readonly title: string
  readonly words: Words
}

export const RegionPair = memo(function RegionPair({ pr, four, paths, v1, v2, title, words }: RegionPairProps): ReactNode {
  const [open, setOpen] = useState(false)
  const count = regionCount(v1) + regionCount(v2)
  const long = count > LONG_LINES
  const folded = long && !open
  return (
    <>
      <div className="conflict-part-head">
        <h5 className="conflict-part-title">{title}</h5>
        {long ? <LongToggle open={open} lines={count} onToggle={() => setOpen(!open)} /> : null}
      </div>
      <div className="conflict-sides">
        <div className="conflict-side" data-side="v1">
          {regionColumn(v1, 'h1', folded, pr, four, paths, words)}
        </div>
        <div className="conflict-side" data-side="v2">
          {regionColumn(v2, 'h2', folded, pr, four, paths, words)}
        </div>
      </div>
    </>
  )
})
