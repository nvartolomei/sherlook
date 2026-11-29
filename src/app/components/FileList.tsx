import { memo, useLayoutEffect, useRef } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import type { Comparison, ObjectId, Row, RowLabel } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { OtherView, PartialRows, ViewName } from '../types.ts'
import { RetryButton } from './FailureNotice.tsx'
import { FileRow, InterdiffMark, LineCounts, RowNote, RowSwitch, UnloadedRow } from './FileRow.tsx'
import { unreachable, viewWords } from './format.ts'
import type { Words } from './format.ts'
import type { Four } from './Hunks.tsx'
import { LineFold } from './LineFold.tsx'
import { listsOf, locate, openedParts, pathOf, sidesOf, viewOfRow } from './rows.ts'
import type { DiffPart, Entry, Lists, Located, Opened, RowChoices } from './rows.ts'
import { Spinner } from './Spinner.tsx'
import {
  ALL_FILES,
  COUNT_SEPARATOR,
  NOT_LOADED,
  NO_FILES,
  UNCHANGED_SO_FAR,
  conflictsMean,
  filesTotalText,
  notInViewText,
  refusalText,
  renamesNotFollowedText,
  resultText,
  rowLoadingText,
  statusCounts,
  statusText,
  unloadedRowText,
  upstreamShareText,
  verdictText,
} from './text.ts'
import { Prose } from './Prose.tsx'

/// How the rows of the list can be drawn in other views than the list's own.
export interface RowViews {
  /// The list's own view, which every row follows unless set to another.
  readonly view: ViewName
  readonly available: readonly ViewName[]
  /// `ComparisonView.views`.
  readonly views: Readonly<Record<ViewName, OtherView | null>>
  /// The nouns of the mode, whatever the view: `WHOLE` or `FOCUSED`.
  readonly sides: Words
  readonly choices: RowChoices
  /// A press on a row's switch: the view pressed, and the view the row draws.
  readonly onFlip: (entry: Entry, view: ViewName, drawn: ViewName) => void
  /// A press in the picker; null shows every file.
  readonly onPick: (entry: Entry | null) => void
  /// A press that opens lines in a diff of a row drawing `view` its row of
  /// `key`: what is open now, and whether that row in full is to be asked for.
  readonly onOpen: (entry: Entry, view: ViewName, key: string, part: DiffPart, open: Opened, load: boolean) => void
  readonly onRetry: () => void
}


interface FileListCommon {
  readonly pr: PullRef
  readonly four: Four
  readonly rowViews: RowViews
  readonly onLoadLarge: (oids: readonly ObjectId[]) => void
}

/// The rows of a finished comparison, or the rows known so far of one that
/// is running (`unloaded: 'loading'`) or has stopped (`unloaded: 'failed'`).
export type FileListProps = FileListCommon &
  (
    | { readonly comparison: Comparison; readonly partial?: undefined; readonly unloaded?: undefined }
    | { readonly partial: PartialRows; readonly unloaded: 'loading' | 'failed'; readonly comparison?: undefined }
  )

function entriesOf(props: FileListProps): readonly Entry[] {
  if (props.comparison !== undefined) return props.comparison.rows.map((row) => ({ planned: row, row }))
  const { planned, rows } = props.partial
  return planned.map((plan, index) => ({ planned: plan, row: rows[index] ?? null }))
}

function pickerStat(row: Row | null, unloaded: 'loading' | 'failed'): ReactNode {
  if (row === null) return <span className="file-stat dim">{unloadedRowText(unloaded)}</span>
  if (row.status === 'not-compared') return <span className="file-stat picker-flag">{statusText(row.status)}</span>
  if (row.status === 'identical') return null
  return (
    <>
      {row.status === 'conflict' ? <span className="file-stat picker-flag">{statusText(row.status)}</span> : null}
      {row.delta.kind === 'lines' ? <LineCounts added={row.delta.added} removed={row.delta.removed} /> : null}
    </>
  )
}

const ignore = (): void => {}

/// The line under a row whose view's rows are not there: on their way, or
/// stopped. Only `ready` has rows; it is not drawn here.
function WaitingLine({ view, other, sides, onRetry }: { view: ViewName; other: OtherView | null; sides: Words; onRetry: () => void }): ReactNode {
  const result = other?.result ?? { state: 'pending' }
  switch (result.state) {
    case 'pending':
    case 'loading':
    case 'ready':
      return (
        <p className="dim" role="status">
          <Spinner /> {rowLoadingText(view, sides)}
        </p>
      )
    case 'blocked':
      return <p className="dim">{resultText(result, viewWords(sides, view))}</p>
    case 'failed':
      return (
        <p className="row-failed">
          <span className="error">{NOT_LOADED}</span> <RetryButton onRetry={onRetry} />
        </p>
      )
    case 'refused':
      return (
        <p className="row-failed">
          <span className="error">{refusalText(result.refusal, viewWords(sides, view))}</span> <RetryButton onRetry={onRetry} />
        </p>
      )
    default:
      return unreachable(result, null)
  }
}

/// What a row draws in one view: a row of a list (the list's own, or the
/// same file's in another view), the list's own row before its result, or
/// a line that says why there is neither.
type Drawing =
  | { readonly kind: 'row'; readonly row: Row; readonly four: Four }
  | { readonly kind: 'unloaded' }
  | { readonly kind: 'note'; readonly found: Located }

function drawingOf(entry: Entry, view: ViewName, lists: Lists, rowViews: RowViews, four: Four): Drawing {
  if (view === rowViews.view) return entry.row === null ? { kind: 'unloaded' } : { kind: 'row', row: entry.row, four }
  const found = locate(sidesOf(rowViews.view, entry), view, lists)
  if (found.kind !== 'found' || found.entry.row === null) return { kind: 'note', found }
  const result = rowViews.views[view]?.result
  return { kind: 'row', row: found.entry.row, four: result?.state === 'ready' ? result.comparison.commits : four }
}

/// Whether the file's interdiff row is there and is not identical.
function inInterdiff(interdiff: Drawing): boolean {
  return interdiff.kind === 'row' && interdiff.row.status !== 'identical'
}

/// The view whose list a row set to `view` waits for: `view`'s own, or the interdiff's.
function awaitedOf(found: Located, view: ViewName): ViewName {
  return found.kind === 'waiting' ? found.view : view
}

/// Whether a note waits for a list that is on its way, as `WaitingLine` draws it with the spinner.
function onItsWay(drawing: Drawing, view: ViewName, views: RowViews['views']): boolean {
  if (drawing.kind !== 'note' || drawing.found.kind === 'absent') return false
  const state = views[awaitedOf(drawing.found, view)]?.result.state ?? 'pending'
  return state === 'pending' || state === 'loading' || state === 'ready'
}

/// Where a row's header stood on the screen when its switch was pressed,
/// and whether the reader has moved since.
interface Flip {
  readonly top: number
  readonly reader: ReaderWatch
}

/// The reader's own moves: a scroll, a press, a key. Not a scroll the browser
/// makes itself, as when a page that got shorter pulls the window up.
interface ReaderWatch {
  moved(): boolean
  stop(): void
}

const READER_MOVES = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const

function watchReader(): ReaderWatch {
  let moved = false
  const stop = (): void => {
    for (const type of READER_MOVES) window.removeEventListener(type, mark, true)
  }
  const mark = (): void => {
    moved = true
    stop()
  }
  for (const type of READER_MOVES) window.addEventListener(type, mark, { capture: true, passive: true })
  return { moved: () => moved, stop }
}

/// The view a file of the list draws now, the view it is set to, and what
/// it draws. Until the row of the view it is set to is there, it keeps the
/// diff it drew at the press.
interface Shown {
  readonly view: ViewName
  readonly set: ViewName
  readonly drawing: Drawing
}

function shownOf(entry: Entry, lists: Lists, rowViews: RowViews, four: Four): Shown {
  const { planned } = entry
  const draw = (view: ViewName) => drawingOf(entry, view, lists, rowViews, four)
  const set = viewOfRow(rowViews.choices, planned.key)
  const prior = rowViews.choices.overrides[planned.key]?.prior
  const wanted = draw(set)
  const held = prior !== undefined && onItsWay(wanted, set, rowViews.views) ? draw(prior) : null
  return prior !== undefined && held?.kind === 'row' ? { view: prior, set, drawing: held } : { view: set, set, drawing: wanted }
}

/// The place of one file in the list, which shows the file in its new view
/// when its own switch is pressed.
///
/// A row whose diff is read from inside has its header stuck to the top of
/// the window, and its start is above the window. Flipped to a shorter view,
/// the row can end above the window too, and the next file's header slides
/// under the pointer; the browser's scroll anchoring cannot help, since what
/// it would anchor to is what went away. So once the row is drawn in the
/// view it was set to (`settled`), and unless the reader has moved since the
/// press, the row starts where its header stood: its header is still under
/// the pointer, and nothing of the row is above the window.
function RowSlot({ settled, children }: { settled: boolean; children: ReactNode }): ReactNode {
  const slot = useRef<HTMLDivElement>(null)
  const flip = useRef<Flip | null>(null)
  const press = (event: MouseEvent): void => {
    if (!(event.target instanceof Element) || event.target.closest('.row-switch button') === null) return
    const head = slot.current?.querySelector('.file-row-head')
    flip.current?.reader.stop()
    flip.current = head == null ? null : { top: head.getBoundingClientRect().top, reader: watchReader() }
  }
  useLayoutEffect(() => {
    const pressed = flip.current
    const row = slot.current?.querySelector('.file-row')
    if (pressed === null || row == null || !settled) return
    flip.current = null
    pressed.reader.stop()
    if (pressed.reader.moved()) return
    // Where the header stands unstuck: under the row's top border.
    const moved = row.getBoundingClientRect().top + row.clientTop - pressed.top
    if (moved !== 0) window.scrollBy(0, moved)
  })
  return (
    <div className="file-slot" ref={slot} onClickCapture={press}>
      {children}
    </div>
  )
}

/// One file of the list, as `shown` says: the list's own row, or the row of
/// the same file in another view, or one line that says why there is none.
/// While it keeps the diff it drew at the press, the button of the view it
/// is set to pulses.
function ListRow(props: {
  entry: Entry
  pr: PullRef
  unloaded: 'loading' | 'failed'
  rowViews: RowViews
  shown: Shown
  /// The labels of the file's interdiff row, once it is there.
  labels: readonly RowLabel[]
  /// Whether the file has changes in the interdiff.
  changes: boolean
  onLoadLarge: (oids: readonly ObjectId[]) => void
}): ReactNode {
  const { entry, pr, rowViews, labels, changes, onLoadLarge } = props
  const { planned, row } = entry
  const { view, set, drawing } = props.shown
  // A row without its result is not yet known well enough to be found in another view.
  const control = (
    <RowSwitch
      shown={view}
      waiting={view === set ? null : set}
      available={row === null ? [] : rowViews.available}
      own={set !== rowViews.view}
      words={rowViews.sides}
      labels={labels}
      marked={changes && view !== 'interdiff'}
      onFlip={(name) => rowViews.onFlip(entry, name, view)}
    />
  )
  const words = viewWords(rowViews.sides, view)
  // Keyed by the view drawn: a long diff or a conflict's lines shown in one view are not shown in another.
  const drawnRow = (): ReactNode => {
    switch (drawing.kind) {
      case 'unloaded':
        return <UnloadedRow key={view} pr={pr} planned={planned} state={props.unloaded} control={control} />
      case 'row':
        return (
          <FileRow
            key={view}
            pr={pr}
            four={drawing.four}
            row={drawing.row}
            words={words}
            onLoadLarge={onLoadLarge}
            control={control}
            opening={{
              parts: openedParts(rowViews.choices, planned.key, view),
              full: rowViews.views[view]?.full[drawing.row.key],
              onOpen: (part, open, load) => rowViews.onOpen(entry, view, drawing.row.key, part, open, load),
              onRetry: rowViews.onRetry,
            }}
          />
        )
      case 'note': {
        const { found } = drawing
        return (
          <RowNote key={view} pr={pr} path={planned.path} control={control}>
            {found.kind === 'absent' ? (
              <p className="dim">{notInViewText(view, rowViews.sides)}</p>
            ) : (
              <WaitingLine
                view={awaitedOf(found, view)}
                other={rowViews.views[awaitedOf(found, view)]}
                sides={rowViews.sides}
                onRetry={rowViews.onRetry}
              />
            )}
          </RowNote>
        )
      }
      default:
        return unreachable(drawing, null)
    }
  }
  return drawnRow()
}

/// The unchanged files as rows, header lines only until one is set to
/// another view, folded under `title` until opened.
function UnchangedFiles({ title, children }: { title: string; children: ReactNode }): ReactNode {
  return (
    <LineFold title={title} className="unchanged-files">
      <div className="unchanged-rows">{children}</div>
    </LineFold>
  )
}

/// The one line that says how a finished comparison came out: the files in
/// all when more than one status has files, then the files by status, each
/// status once, then the lines. The count of unchanged files is the control
/// that lists them.
function Summary(props: { comparison: Comparison; unchanged: ReactNode; words: Words }): ReactNode {
  const { comparison, unchanged, words } = props
  const { summary, commits } = comparison
  const counts = statusCounts(summary)
  const differing = counts.filter((part) => part.status !== 'identical')
  const same = counts.find((part) => part.status === 'identical')
  const total = filesTotalText(summary)
  const share = upstreamShareText(summary, words)
  const verdict = verdictText(summary, commits, words)
  const renames = renamesNotFollowedText(comparison, words)
  return (
    <div className="files-summary">
      <div className="files-counts">
        {counts.length === 0 ? <span>{NO_FILES}</span> : null}
        {total === null ? null : <span className="files-total">{total}</span>}
        {differing.map((part, index) => (
          <span key={part.status} className="files-count" data-status={part.status}>
            {index === 0 ? '' : COUNT_SEPARATOR}
            {part.text}
          </span>
        ))}
        {summary.added === 0 && summary.removed === 0 ? null : (
          <span className="files-lines">
            <LineCounts added={summary.added} removed={summary.removed} />
            {share === null ? null : (
              <span className="dim">
                <Prose text={share} />
              </span>
            )}
          </span>
        )}
        {same === undefined ? null : <UnchangedFiles title={same.text}>{unchanged}</UnchangedFiles>}
      </div>
      {renames === null ? null : (
        <p className="result-renames">
          <Prose text={renames} />
        </p>
      )}
      {verdict === null ? null : (
        <p className="result-verdict" data-verdict={summary.verdict}>
          {verdict}
        </p>
      )}
      {summary.counts.conflict === 0 ? null : (
        <p className="conflicts-mean dim">
          <Prose text={conflictsMean(words)} />
        </p>
      )}
    </div>
  )
}

export const FileList = memo(function FileList(props: FileListProps): ReactNode {
  const { pr, four, rowViews, onLoadLarge } = props
  const words = viewWords(rowViews.sides, rowViews.view)
  const unloaded = props.unloaded ?? 'failed'
  const { picked } = rowViews.choices

  const entries = entriesOf(props)
  const lists = listsOf(rowViews.views, rowViews.view, entries)
  const unchanged = (entry: Entry) => entry.row !== null && entry.row.status === 'identical'
  const pick = picked === null ? null : locate(picked, rowViews.view, lists)
  const selected = pick !== null && pick.kind === 'found' ? pick.entry.planned.key : null
  // A picked file that is unchanged leaves the fold for as long as it is picked.
  const pickable = entries.filter((entry) => !unchanged(entry) || entry.planned.key === selected)
  const folded = entries.filter((entry) => unchanged(entry) && entry.planned.key !== selected)
  const shown = selected === null ? pickable : pickable.filter(({ planned }) => planned.key === selected)
  const interdiffOf = (entry: Entry) => drawingOf(entry, 'interdiff', lists, rowViews, four)
  const drawRow = (entry: Entry) => {
    const shown = shownOf(entry, lists, rowViews, four)
    const interdiff = interdiffOf(entry)
    const labels = interdiff.kind === 'row' ? interdiff.row.labels : []
    return (
      <RowSlot key={entry.planned.key} settled={shown.view === shown.set}>
        <ListRow
          entry={entry}
          pr={pr}
          unloaded={unloaded}
          rowViews={rowViews}
          shown={shown}
          labels={labels}
          changes={inInterdiff(interdiff)}
          onLoadLarge={onLoadLarge}
        />
      </RowSlot>
    )
  }
  const fold = folded.map(drawRow)

  return (
    <div className="file-list">
      {props.comparison !== undefined ? (
        <Summary comparison={props.comparison} unchanged={fold} words={words} />
      ) : folded.length === 0 ? null : (
        <div className="files-summary">
          <div className="files-counts">
            <UnchangedFiles title={UNCHANGED_SO_FAR}>{fold}</UnchangedFiles>
          </div>
        </div>
      )}
      {pickable.length < 2 ? null : (
        <div className="file-picker">
          <button
            type="button"
            className={`file-entry${selected === null ? ' file-selected' : ''}`}
            aria-pressed={selected === null}
            onClick={() => rowViews.onPick(null)}
          >
            {ALL_FILES}
          </button>
          {pickable.map((entry) => (
            <button
              key={entry.planned.key}
              type="button"
              className={`file-entry${selected === entry.planned.key ? ' file-selected' : ''}`}
              aria-pressed={selected === entry.planned.key}
              data-status={entry.row === null ? 'unloaded' : entry.row.status}
              onClick={() => rowViews.onPick(entry)}
            >
              <span className="file-entry-path">{entry.planned.path}</span>
              {pickerStat(entry.row, unloaded)}
              {rowViews.view !== 'interdiff' && inInterdiff(interdiffOf(entry)) ? <InterdiffMark /> : null}
            </button>
          ))}
        </div>
      )}
      {pick !== null && (pick.kind === 'waiting' || pick.kind === 'unknown') ? (
        <RowNote pr={pr} path={pathOf(picked ?? {})} control={<RowSwitch shown={rowViews.view} waiting={null} available={[]} words={rowViews.sides} onFlip={ignore} />}>
          <WaitingLine
            view={pick.kind === 'waiting' ? pick.view : rowViews.view}
            other={pick.kind === 'waiting' ? rowViews.views[pick.view] : null}
            sides={rowViews.sides}
            onRetry={rowViews.onRetry}
          />
        </RowNote>
      ) : (
        shown.map(drawRow)
      )}
    </div>
  )
})
