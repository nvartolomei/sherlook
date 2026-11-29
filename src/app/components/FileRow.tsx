import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ObjectId, PlannedRow, Row, RowLabel } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { FullRowView, ViewName } from '../types.ts'
import { ConflictPanel } from './ConflictPanel.tsx'
import { pullFileUrl, pullUrl, unreachable } from './format.ts'
import type { Words } from './format.ts'
import { Hunks } from './Hunks.tsx'
import type { Four, Opening } from './Hunks.tsx'
import { CLOSED, isSideLabel } from './rows.ts'
import type { DiffPart, Opened } from './rows.ts'
import {
  COMMENT_ON_GITHUB,
  IN_INTERDIFF,
  LOAD_ANYWAY,
  MARKS_IN_INTERDIFF,
  conflictRowDelta,
  conflictRowSame,
  fallbackTitle,
  labelText,
  notComparedText,
  ROW_VIEW_CHOICE,
  VIEWS,
  tagText,
  wholeFileChange,
  unloadedRowText,
  viewText,
  viewTitle,
} from './text.ts'
import { Prose } from './Prose.tsx'

/// Lines added and removed, as "+3 -2". The two numbers stay on one line.
export function LineCounts({ added, removed }: { added: number; removed: number }): ReactNode {
  return (
    <span className="line-counts">
      <span className="file-stat file-stat-add">+{added}</span> <span className="file-stat file-stat-del">-{removed}</span>
    </span>
  )
}

/// One file of the comparison: its path, counts, status and labels, then
/// what its status calls for.
export interface FileRowProps {
  readonly pr: PullRef
  readonly four: Four
  readonly row: Row
  /// The nouns of the comparison the row belongs to.
  readonly words: Words
  readonly onLoadLarge: (oids: readonly ObjectId[]) => void
  /// Drawn at the end of the header line: the row's switch.
  readonly control: ReactNode
  /// Absent where the diffs keep their gaps closed.
  readonly opening?: RowOpening
}

/// What a row opened in its diffs, its row in full, and the calls that open more.
export interface RowOpening {
  readonly parts: Readonly<Partial<Record<DiffPart, Opened>>>
  /// The row's entry in `OtherView.full`.
  readonly full: FullRowView | undefined
  readonly onOpen: Opening['onOpen']
  readonly onRetry: () => void
}

function openingOf(opening: RowOpening | undefined, part: DiffPart): Opening | undefined {
  if (opening === undefined) return undefined
  const { parts, full, onOpen, onRetry } = opening
  return { part, open: parts[part] ?? CLOSED, full, onOpen, onRetry }
}
/// `call` as one function for the life of the component, so that a memo
/// below it holds; it runs the `call` of the latest render.
function useSteady<Args extends unknown[]>(call: (...args: Args) => void): (...args: Args) => void {
  const latest = useRef(call)
  useLayoutEffect(() => {
    latest.current = call
  })
  return useCallback((...args: Args) => latest.current(...args), [])
}

/// The corner that marks a file with changes in the interdiff where another
/// view is drawn, and the interdiff button on the files title line while
/// some file has them. It sits in the top left corner of the nearest
/// positioned box.
export function InterdiffMark({ button = false }: { button?: boolean }): ReactNode {
  const said = button ? MARKS_IN_INTERDIFF : IN_INTERDIFF
  return <span className="interdiff-mark" role="img" aria-label={said} title={said} />
}

/// The choice of the diff one file shows, at the end of its header line:
/// the title line's three views, in its order, drawn quieter. One that
/// cannot be chosen is disabled.
export interface RowSwitchProps {
  readonly shown: ViewName
  /// The view the row is set to while its row is on its way and `shown` is drawn in its place.
  readonly waiting: ViewName | null
  readonly available: readonly ViewName[]
  /// True when the row is set to another view than the files title line's:
  /// the switch, and the header it stands in, then stand out.
  readonly own?: boolean
  /// The nouns of the mode, as the title line's buttons say them.
  readonly words: Words
  /// The side labels of the file's interdiff row, drawn before the buttons.
  readonly labels?: readonly RowLabel[]
  /// True when the file has changes in the interdiff and another view is
  /// drawn: the header then carries `InterdiffMark`.
  readonly marked?: boolean
  readonly onFlip: (view: ViewName) => void
}

export function RowSwitch({ shown, waiting, available, own = false, words, labels = [], marked = false, onFlip }: RowSwitchProps): ReactNode {
  return (
    <>
      {marked ? <InterdiffMark /> : null}
      {labels.filter(isSideLabel).map((label, index) => (
        <span key={index} className="row-label">
          {labelText(label, words)}
        </span>
      ))}
      <div className="row-switch" role="group" aria-label={ROW_VIEW_CHOICE} data-own-view={own || undefined}>
        {VIEWS.map((name) => (
          <button
            key={name}
            type="button"
            className="row-choice"
            aria-pressed={name === shown}
            aria-busy={name === waiting || undefined}
            disabled={!available.includes(name)}
            title={viewTitle(name, words)}
            onClick={() => onFlip(name)}
          >
            {viewText(name)}
          </button>
        ))}
      </div>
    </>
  )
}

/// A row's header line: what the row draws, then its switch, which keeps
/// its own place so that the line is as tall with it as without.
function RowHead({ children, control }: { children: ReactNode; control: ReactNode }): ReactNode {
  return (
    <header className="file-row-head">
      <div className="file-row-facts">{children}</div>
      <div className="file-row-side">{control}</div>
    </header>
  )
}

function rowCounts(row: Row): ReactNode {
  if (row.status !== 'changed' && row.status !== 'conflict') return null
  return row.delta.kind === 'lines' ? <LineCounts added={row.delta.added} removed={row.delta.removed} /> : null
}

function rowBody({ pr, four, row, words, onLoadLarge, opening }: FileRowProps): ReactNode {
  const own = openingOf(opening, 'delta')
  switch (row.status) {
    case 'identical':
      return null
    case 'changed':
      return <Hunks pr={pr} four={four} paths={row.paths} delta={row.delta} words={words} opening={own} />
    case 'conflict':
      return (
        <>
          {row.conflicts.map((item, index) => (
            <ConflictPanel key={index} pr={pr} four={four} paths={row.paths} item={item} index={index} words={words} />
          ))}
          {row.delta.kind === 'lines' ? (
            <h4 className="row-part-title">{conflictRowDelta(row.conflicts.length)}</h4>
          ) : null}
          {row.delta.kind === 'none' ? (
            <p className="delta-note dim">{conflictRowSame(words)}</p>
          ) : (
            <Hunks pr={pr} four={four} paths={row.paths} delta={row.delta} words={words} opening={own} />
          )}
        </>
      )
    case 'not-compared': {
      const { reason } = row
      return (
        <>
          <p className="not-compared-reason">
            <Prose text={notComparedText(reason, words)} />
            {reason.kind === 'too-large' ? (
              <button
                type="button"
                className="load-anyway"
                onClick={() => onLoadLarge(reason.blobs.map((blob) => blob.oid))}
              >
                {LOAD_ANYWAY}
              </button>
            ) : null}
          </p>
          {row.fallbacks.map((fallback, index) => (
            <div key={index} className="fallback" data-from={fallback.from}>
              <h4 className="row-part-title">
                <Prose text={fallbackTitle(fallback.from, words)} />
              </h4>
              <Hunks
                pr={pr}
                four={four}
                paths={row.paths}
                delta={fallback.delta}
                words={words}
                opening={openingOf(opening, fallback.from)}
              />
            </div>
          ))}
        </>
      )
    }
    default:
      return unreachable(row, null)
  }
}

/// A file's path in its header, as a link to the file in the pull request
/// on GitHub, to comment on it there. `at` is the path GitHub shows the file
/// at: its path in the new head where it has one. Until the file's place in
/// GitHub's diff is worked out, and where it cannot be, the link opens the
/// pull request's files.
function FilePath({ pr, path, at }: { pr: PullRef; path: string; at: string }): ReactNode {
  const [place, setPlace] = useState<{ readonly at: string; readonly url: string } | null>(null)
  useEffect(() => {
    let current = true
    pullFileUrl(pr, at).then(
      (url) => {
        if (current && url !== null) setPlace({ at, url })
      },
      () => {},
    )
    return () => {
      current = false
    }
  }, [pr, at])
  const page = pullUrl(pr)
  if (page === null) return <span className="file-path">{path}</span>
  const url = place?.at === at ? place.url : `${page}/changes`
  return (
    <a className="file-path file-link" href={url} target="_blank" rel="noreferrer" title={COMMENT_ON_GITHUB}>
      {path}
    </a>
  )
}

export const FileRow = memo(function FileRow(props: FileRowProps): ReactNode {
  const { row, words, opening } = props
  // Hunks are drawn again only when what they show changes, not on every new closure.
  const onOpen = useSteady((part: DiffPart, open: Opened, load: boolean) => opening?.onOpen(part, open, load))
  const tag = tagText(row)
  return (
    <article className="file-row" data-status={row.status}>
      <RowHead control={props.control}>
        <FilePath pr={props.pr} path={row.path} at={row.paths.new ?? row.paths.upstream ?? row.path} />
        {rowCounts(row)}
        {tag === null ? null : <span className={`status-tag status-${row.status}`}>{tag}</span>}
        {row.labels
          .filter((label) => label !== wholeFileChange(row) && !isSideLabel(label))
          .map((label, index) => (
            <span key={index} className="row-label">
              {labelText(label, words)}
            </span>
          ))}
      </RowHead>
      {rowBody(opening === undefined ? props : { ...props, opening: { ...opening, onOpen } })}
    </article>
  )
})

/// A planned row whose result is not there: still loading, or not loaded
/// because the comparison stopped. It is never drawn as an empty diff.
export interface UnloadedRowProps {
  readonly pr: PullRef
  readonly planned: PlannedRow
  readonly state: 'loading' | 'failed'
  readonly control: ReactNode
}

export const UnloadedRow = memo(function UnloadedRow({ pr, planned, state, control }: UnloadedRowProps): ReactNode {
  return (
    <article className="file-row file-row-unloaded" data-status={state === 'loading' ? 'loading' : 'not-loaded'}>
      <RowHead control={control}>
        <FilePath pr={pr} path={planned.path} at={planned.paths.new ?? planned.paths.upstream ?? planned.path} />
        <span className="status-tag status-unloaded">{unloadedRowText(state)}</span>
      </RowHead>
    </article>
  )
})

/// A file set to a view that draws no row of it: its path, and one line
/// under the header that says why (the view has no row for it, or its
/// comparison is not there).
export interface RowNoteProps {
  readonly pr: PullRef
  readonly path: string
  readonly control: ReactNode
  /// The line under the header.
  readonly children: ReactNode
}

export const RowNote = memo(function RowNote({ pr, path, control, children }: RowNoteProps): ReactNode {
  return (
    <article className="file-row" data-status="none">
      <RowHead control={control}>
        <FilePath pr={pr} path={path} at={path} />
      </RowHead>
      <div className="row-note">{children}</div>
    </article>
  )
})
