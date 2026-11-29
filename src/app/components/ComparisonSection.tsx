import { memo, useState } from 'react'
import type { ReactNode } from 'react'
import type { ObjectId } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { ComparisonView, FocusView, ResultView, ViewName } from '../types.ts'
import { CommitList } from './CommitList.tsx'
import { FailureNotice, RetryButton } from './FailureNotice.tsx'
import { FileList } from './FileList.tsx'
import { InterdiffMark } from './FileRow.tsx'
import type { RowViews } from './FileList.tsx'
import { unreachable, viewWords } from './format.ts'
import type { Words } from './format.ts'
import type { Four } from './Hunks.tsx'
import { choicesFor, entriesOfResult, flipped, knownSides, listsOf, sidesOf, sidesShown, withOpened } from './rows.ts'
import type { Entry, Lists, RowChoices } from './rows.ts'
import { listsCommits } from './sections.ts'
import { Spinner } from './Spinner.tsx'
import {
  ALL_COMMITS,
  FOCUSED,
  FOCUS_PENDING,
  ROOM_LEFT_BLANK,
  VIEWS,
  VIEW_CHOICE,
  wholeWords,
  filesMean,
  focusMethod,
  focusTitle,
  focusUnusableText,
  progressOf,
  resultText,
  viewText,
  viewTitle,
} from './text.ts'

const FILES_TITLE = '## files'

type Named = Extract<ComparisonView, { kind: 'named' }>

/// The comparison of the selected pair, its commits and its files, drawn
/// from the view and nothing else. The pair itself is chosen in the pushes.
export interface ComparisonSectionProps {
  readonly pr: PullRef
  readonly comparison: Named
  /// The branch the pull request merges into, as GitHub names it: the
  /// sentences about the target branch name it.
  readonly branch?: string
  /// Compares one line of the commit list alone; null compares the whole versions again.
  readonly onSelectCommit: (index: number | null) => void
  /// Chooses which diff the files show.
  readonly onSelectView: (view: ViewName) => void
  /// Asks for a view's comparison of the sides shown, for a file set to that view.
  readonly onLoadView: (view: ViewName) => void
  /// Asks for a row of a view's comparison in full, by its `Row.key`, for the lines its diff leaves out.
  readonly onLoadRowInFull: (view: ViewName, key: string) => void
  /// Starts the checks of the commit list that are 'not-asked'.
  readonly onCheckCommits: () => void
  readonly onRetry: () => void
  readonly onLoadLarge: (oids: readonly ObjectId[]) => void
  /// `View.hasToken`.
  readonly hasToken: boolean
  /// Whether the commit list and the result print their failure: false when
  /// an earlier part of the page printed the same one.
  readonly printList: boolean
  readonly printResult: boolean
}

/// How far the comparison has come, for a result that is still loading.
function Progress({ result, words }: { result: Extract<ResultView, { state: 'loading' }>; words: Words }): ReactNode {
  const progress = result.partial === null ? null : progressOf(result.partial)
  return (
    <div className="result-state" role="status">
      <p className="dim">
        <Spinner /> {resultText(result, words)}
      </p>
      {progress === null ? null : (
        <div className="progress" aria-hidden="true">
          <div className="progress-done" style={{ width: `${progress.total === 0 ? 0 : (100 * progress.done) / progress.total}%` }} />
        </div>
      )}
    </div>
  )
}

/// What a result that draws files says above them: progress while it
/// loads, what stopped it once it has failed, nothing when it is ready.
function ResultNotice(props: {
  result: Extract<ResultView, { state: 'loading' | 'failed' | 'ready' }>
  words: Words
  hasToken: boolean
  printFailure: boolean
  onRetry: () => void
}): ReactNode {
  const { result, words } = props
  switch (result.state) {
    case 'loading':
      return <Progress result={result} words={words} />
    case 'failed':
      return (
        <>
          {props.printFailure ? (
            <FailureNotice failure={result.failure} retryAt={result.retryAt} onRetry={props.onRetry} hasToken={props.hasToken} />
          ) : null}
          <p className="result-state dim">{resultText(result, words)}</p>
        </>
      )
    case 'ready':
      return null
    default:
      return unreachable(result, null)
  }
}

function Result(props: {
  pr: PullRef
  four: Four | null
  result: ResultView
  hasToken: boolean
  printFailure: boolean
  rowViews: RowViews
  onRetry: () => void
  onLoadLarge: (oids: readonly ObjectId[]) => void
}): ReactNode {
  const { pr, four, result, rowViews, onLoadLarge } = props
  const words = viewWords(rowViews.sides, rowViews.view)
  switch (result.state) {
    case 'pending':
      return (
        <p className="result-state dim" role="status">
          <Spinner /> {resultText(result, words)}
        </p>
      )
    case 'blocked':
      return <p className="result-state dim">{resultText(result, words)}</p>
    case 'refused':
      return (
        <div className="result-state failure" role="alert">
          <span className="error">{resultText(result, words)}</span>
          <RetryButton onRetry={props.onRetry} />
        </div>
      )
    case 'loading':
    case 'failed':
    case 'ready': {
      const files =
        result.state === 'ready' ? (
          <FileList
            pr={pr}
            four={result.comparison.commits}
            comparison={result.comparison}
            rowViews={rowViews}
            onLoadLarge={onLoadLarge}
          />
        ) : result.partial === null || four === null ? null : (
          <FileList
            pr={pr}
            four={four}
            partial={result.partial}
            unloaded={result.state === 'loading' ? 'loading' : 'failed'}
            rowViews={rowViews}
            onLoadLarge={onLoadLarge}
          />
        )
      // The file list is the second child in each of the three states, so
      // React keeps it, and with it a picked file and an opened panel, when
      // the comparison goes from loading to ready or to failed.
      return (
        <>
          <ResultNotice
            result={result}
            words={words}
            hasToken={props.hasToken}
            printFailure={props.printFailure}
            onRetry={props.onRetry}
          />
          {files}
        </>
      )
    }
    default:
      return unreachable(result, null)
  }
}

/// The choice among the diffs of the same files, on the title line of the
/// files. All of them stand there always, in one order: one that cannot be
/// chosen is disabled, so the line keeps its shape from commit to commit.
/// While another view is shown and the interdiff has changes, its button
/// carries the corner of the files that have them.
function ViewSwitch(props: { view: Named['view']; words: Words; marked: boolean; onSelectView: (view: ViewName) => void }): ReactNode {
  const { view, words, marked, onSelectView } = props
  return (
    <div className="view-switch" role="group" aria-label={VIEW_CHOICE}>
      {VIEWS.map((name) => (
        <button
          key={name}
          type="button"
          className="view-choice"
          aria-pressed={name === view.shown}
          disabled={!view.available.includes(name)}
          title={viewTitle(name, words)}
          onClick={() => onSelectView(name)}
        >
          {viewText(name)}
          {marked && name === 'interdiff' ? <InterdiffMark button /> : null}
        </button>
      ))}
    </div>
  )
}

function listsAtHand(comparison: Named): Lists {
  return listsOf(comparison.views, comparison.view.shown, entriesOfResult(comparison.result))
}

/// Whether a file of `from`'s list can be found in `to`'s without the interdiff.
function meet(from: ViewName, to: ViewName): boolean {
  return sidesShown(from).some((side) => sidesShown(to).includes(side))
}

/// What the rows of the list need to be drawn in the view each is set to,
/// and what a press on a row's switch or on the picker does.
function rowViewsOf(
  comparison: Named,
  sides: Words,
  stored: RowChoices | null,
  calls: {
    setStored: (choices: RowChoices) => void
    onLoadView: (view: ViewName) => void
    onLoadRowInFull: (view: ViewName, key: string) => void
    onRetry: () => void
  },
): RowViews {
  const { view, views } = comparison
  const choices = choicesFor(stored, comparison.sides, view.shown)
  const onFlip = (entry: Entry, name: ViewName, drawn: ViewName): void => {
    calls.setStored(flipped(choices, entry.planned.key, name, drawn))
    if (name === view.shown) return
    if (views[name] === null) calls.onLoadView(name)
    if (!meet(view.shown, name) && views.interdiff === null) calls.onLoadView('interdiff')
  }
  const onPick = (entry: Entry | null): void => {
    const picked = entry === null ? null : knownSides(sidesOf(view.shown, entry), listsAtHand(comparison))
    calls.setStored({ ...choices, picked })
  }
  const onOpen: RowViews['onOpen'] = (entry, drawn, key, part, open, load) => {
    calls.setStored(withOpened(choices, entry.planned.key, drawn, part, open))
    if (load) calls.onLoadRowInFull(drawn, key)
  }
  return { view: view.shown, available: view.available, views, sides, choices, onFlip, onPick, onOpen, onRetry: calls.onRetry }
}

/// The choices once `name` is pressed on the title line: every row follows
/// it, and the picked file stays, with all that the lists at hand know of
/// it. When only the interdiff can find it in `name`'s list, it is asked for.
function withDefault(comparison: Named, choices: RowChoices, name: ViewName, onLoadView: (view: ViewName) => void): RowChoices {
  const picked = choices.picked === null ? null : knownSides(choices.picked, listsAtHand(comparison))
  const known = picked !== null && sidesShown(name).some((side) => picked[side] !== undefined)
  if (picked !== null && !known && comparison.views.interdiff === null) onLoadView('interdiff')
  return { ...choices, view: name, overrides: {}, opened: {}, picked }
}

/// Above the files of a focus: which commit is looked at alone and which
/// diff of it is shown, or why none is, and the way back to the whole versions.
function FocusNotice(props: { focus: FocusView; view: ViewName; onSelectCommit: (index: null) => void }): ReactNode {
  const { focus, view, onSelectCommit } = props
  const all = (
    <button type="button" className="all-commits" onClick={() => onSelectCommit(null)}>
      {ALL_COMMITS}
    </button>
  )
  switch (focus.state) {
    case 'pending':
      return (
        <p className="section-note" data-focus={focus.state}>
          {FOCUS_PENDING} {all}
        </p>
      )
    case 'unusable':
      return (
        <p className="section-note" data-focus={focus.state}>
          <span className="error">{focusUnusableText(focus)}</span> {all}
        </p>
      )
    case 'ready':
      return (
        <p className="section-note" data-focus={focus.state}>
          <span className="focus-title">{focusTitle(focus, view)}</span> {focusMethod(view)} {all}
        </p>
      )
    default:
      return unreachable(focus, null)
  }
}

/// The reader's choices among the files, kept by `ComparisonSection`.
export interface StoredChoices {
  readonly stored: RowChoices | null
  readonly setStored: (choices: RowChoices) => void
}

/// The pair of pushes a comparison is of, in its pull request. The reader's
/// choices among the files, and each file's own state, belong to one pair.
function pairOf(pr: PullRef, comparison: Named): string {
  return `${pr.repo.owner}/${pr.repo.name}#${pr.number} ${comparison.key}`
}

/// The section stays from pair to pair, and a new pair starts with no
/// choices. Were it drawn anew for each pair, the files and the room under
/// them would leave the page before the new ones came, and a browser that
/// lays out in between, as Safari does, would pull the window up to the
/// shorter page: the pushes table would jump under the pointer.
export const ComparisonSection = memo(function ComparisonSection(props: ComparisonSectionProps): ReactNode {
  const pair = pairOf(props.pr, props.comparison)
  const [kept, setKept] = useState<{ readonly pair: string; readonly stored: RowChoices | null }>({ pair, stored: null })
  const setStored = (stored: RowChoices): void => setKept({ pair, stored })
  return <ComparisonSectionBody {...props} stored={kept.pair === pair ? kept.stored : null} setStored={setStored} />
})

/// The section as drawn from the view and the choices, with no state of its own.
export function ComparisonSectionBody({
  pr,
  comparison,
  branch,
  onSelectCommit,
  onSelectView,
  onLoadView,
  onLoadRowInFull,
  onCheckCommits,
  onRetry,
  onLoadLarge,
  hasToken,
  printList,
  printResult,
  stored,
  setStored,
}: ComparisonSectionProps & StoredChoices): ReactNode {
  const { result, four, focus, view } = comparison
  const sides = focus === null ? wholeWords(branch ?? null) : FOCUSED
  const interdiff = comparison.views.interdiff?.result
  const marked = view.shown !== 'interdiff' && interdiff?.state === 'ready' && interdiff.comparison.summary.verdict !== 'equal'
  const rows = rowViewsOf(comparison, sides, stored, { setStored, onLoadView, onLoadRowInFull, onRetry })
  const onDefault = (name: ViewName): void => {
    setStored(withDefault(comparison, rows.choices, name, onLoadView))
    onSelectView(name)
  }
  // A row's own state (a long diff or a conflict's lines shown) belongs to one comparison: its pair and its four commits.
  const compared = `${pairOf(pr, comparison)} ${four === null ? '' : `${four.b1} ${four.h1} ${four.b2} ${four.h2}`}`
  // An unusable focus says itself that nothing is compared, and why.
  const stated = focus !== null && focus.state === 'unusable' && result.state === 'blocked'
  return (
    <>
      {listsCommits(comparison) ? (
        <CommitList
          commits={comparison.commits}
          focus={focus}
          pr={pr}
          onSelectCommit={onSelectCommit}
          onCheckCommits={onCheckCommits}
          onRetry={onRetry}
          hasToken={hasToken}
          printFailure={printList}
        />
      ) : null}
      <section id="files" className="section files" data-result={result.state}>
        <div className="files-head">
          <h2>{FILES_TITLE}</h2>
          <ViewSwitch view={view} words={sides} marked={marked} onSelectView={onDefault} />
        </div>
        {focus === null ? (
          <p className="section-note">{filesMean(view.shown)}</p>
        ) : (
          <FocusNotice focus={focus} view={view.shown} onSelectCommit={onSelectCommit} />
        )}
        {stated ? null : (
          <Result
            key={compared}
            pr={pr}
            four={four}
            result={result}
            hasToken={hasToken}
            printFailure={printResult}
            rowViews={rows}
            onRetry={onRetry}
            onLoadLarge={onLoadLarge}
          />
        )}
        <div className="files-room" aria-hidden="true">
          {ROOM_LEFT_BLANK}
        </div>
      </section>
    </>
  )
}
