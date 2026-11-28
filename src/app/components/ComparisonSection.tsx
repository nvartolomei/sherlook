import { memo, useState } from 'react'
import type { ReactNode } from 'react'
import type { CommitSha, ObjectId } from '../../core/types.ts'
import type { PullRef } from '../../github/types.ts'
import type { HeadChoice } from '../../history/types.ts'
import type { ComparisonView, FocusView, ResultView, VersionView, ViewName } from '../types.ts'
import { CommitList } from './CommitList.tsx'
import { FailureNotice, RetryButton } from './FailureNotice.tsx'
import { FileList } from './FileList.tsx'
import type { RowViews } from './FileList.tsx'
import { commitUrl, shortSha, unreachable, viewWords } from './format.ts'
import type { Words } from './format.ts'
import type { Four } from './Hunks.tsx'
import { LineFold } from './LineFold.tsx'
import { choicesFor, entriesOfResult, flipped, knownSides, listsOf, sidesOf, sidesShown, withOpened } from './rows.ts'
import type { Entry, Lists, RowChoices } from './rows.ts'
import { Spinner } from './Spinner.tsx'
import {
  ALL_COMMITS,
  FOCUSED,
  FOCUS_PENDING,
  BRANCH_MEANS,
  METHOD_NO_OLD,
  OLD_CHOICE_USE,
  NEW,
  NO_OLD_VERSION,
  OLD,
  OLD_VERSION_CHOICE,
  ROOM_LEFT_BLANK,
  VIEWS,
  VIEW_CHOICE,
  WHOLE,
  behindText,
  commitsFailure,
  filesMean,
  focusMethod,
  focusTitle,
  focusUnusableText,
  headChoiceText,
  methodText,
  ownCommitsText,
  printedOnce,
  progressOf,
  resultText,
  tipText,
  unnamedText,
  versionText,
  viewText,
  viewTitle,
} from './text.ts'
import type { FailedPart } from './text.ts'

const TITLE = '## comparison'
const FILES_TITLE = '## files'
const NONE = 'none'

/// The comparison of the selected pair, drawn from the view and nothing else.
export interface ComparisonSectionProps {
  readonly pr: PullRef
  readonly comparison: ComparisonView
  /// The branch the pull request merges into, as GitHub names it.
  readonly baseBranch?: string
  readonly onSelectOld: (old: CommitSha | 'none') => void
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
}

type Named = Extract<ComparisonView, { kind: 'named' }>

function commitLink(pr: PullRef, sha: CommitSha, text: string): ReactNode {
  const url = commitUrl(pr.repo, sha)
  return url === null ? (
    text
  ) : (
    <a className="ext-link" href={url} target="_blank" rel="noreferrer">
      {text}
    </a>
  )
}

function OldSelect(props: {
  selection: Named['selection']
  choices: readonly HeadChoice[]
  onSelectOld: (old: CommitSha | 'none') => void
}): ReactNode {
  const { old } = props.selection
  const listed = old === 'none' || props.choices.some((choice) => choice.sha === old.sha)
  const choices = listed ? props.choices : [...props.choices, old]
  return (
    <select
      className="old-select"
      aria-label={OLD_VERSION_CHOICE}
      value={old === 'none' ? NONE : old.sha}
      onChange={(event) => {
        const value = event.target.value
        const choice = choices.find((candidate) => candidate.sha === value)
        if (value === NONE) props.onSelectOld('none')
        else if (choice !== undefined) props.onSelectOld(choice.sha)
      }}
    >
      <option value={NONE}>{NO_OLD_VERSION}</option>
      {choices.map((choice) => (
        <option key={choice.sha} value={choice.sha}>
          {headChoiceText(choice)}
        </option>
      ))}
    </select>
  )
}

/// What is known of a version, after its name and its head. A version that
/// failed says "not loaded", and why when `printFailure` is true: a failure
/// that several parts share is printed by the first of them.
function VersionFacts(props: {
  pr: PullRef
  head: HeadChoice | 'none'
  view: VersionView
  hasToken: boolean
  printFailure: boolean
  onRetry: () => void
}): ReactNode {
  const { pr, head, view, hasToken } = props
  const sha = head === 'none' ? null : head.sha
  switch (view.state) {
    case 'empty':
      return <div className="version-facts" />
    case 'resolving':
      return (
        <div className="version-facts dim" role="status">
          <Spinner /> {versionText(view, sha)}
        </div>
      )
    case 'failed':
      return (
        <div className="version-facts">
          <span className="error">{versionText(view, sha)}</span>
          {props.printFailure ? (
            <FailureNotice failure={view.failure} retryAt={view.retryAt} onRetry={props.onRetry} hasToken={hasToken} />
          ) : null}
        </div>
      )
    case 'unavailable':
      return <div className="version-facts error">{versionText(view, sha)}</div>
    case 'based':
      return (
        <div className="version-facts">
          <span>
            {ownCommitsText(view)} {commitLink(pr, view.version.base, shortSha(view.version.base))}
          </span>
          <LineFold title={behindText(view)} className="version-tip dim">
            {tipText(view.tip)}
          </LineFold>
        </div>
      )
    default:
      return unreachable(view, null)
  }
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
function ViewSwitch(props: { view: Named['view']; words: Words; onSelectView: (view: ViewName) => void }): ReactNode {
  const { view, words, onSelectView } = props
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

export const ComparisonSection = memo(function ComparisonSection(props: ComparisonSectionProps): ReactNode {
  const [stored, setStored] = useState<RowChoices | null>(null)
  return <ComparisonSectionBody {...props} stored={stored} setStored={setStored} />
})

/// The section as drawn from the view and the choices, with no state of its own.
export function ComparisonSectionBody({
  pr,
  comparison,
  baseBranch,
  onSelectOld,
  onSelectCommit,
  onSelectView,
  onLoadView,
  onLoadRowInFull,
  onCheckCommits,
  onRetry,
  onLoadLarge,
  hasToken,
  stored,
  setStored,
}: ComparisonSectionProps & StoredChoices): ReactNode {
  if (comparison.kind === 'unnamed') {
    return (
      <section className="section comparison" data-kind="unnamed">
        <h2>{TITLE}</h2>
        <p className="error">{unnamedText(comparison.param, comparison.text)}</p>
      </section>
    )
  }
  const { selection, result, four, focus, view } = comparison
  const sides = focus === null ? WHOLE : FOCUSED
  const rows = rowViewsOf(comparison, sides, stored, { setStored, onLoadView, onLoadRowInFull, onRetry })
  const onDefault = (name: ViewName): void => {
    setStored(withDefault(comparison, rows.choices, name, onLoadView))
    onSelectView(name)
  }
  // A row's own state (a long diff or a conflict's lines shown) belongs to one comparison: its four commits.
  const compared = four === null ? '' : `${four.b1} ${four.h1} ${four.b2} ${four.h2}`
  // An unusable focus says itself that nothing is compared, and why.
  const stated = focus !== null && focus.state === 'unusable' && result.state === 'blocked'
  // A pending list under a blocked result waits for a base that is not coming.
  const listCommits = comparison.commits.state !== 'pending' || result.state !== 'blocked'
  const failedOf = (view: VersionView | ResultView): FailedPart | null => (view.state === 'failed' ? view : null)
  const [printOld, printNew, printList, printResult] = printedOnce(
    [failedOf(comparison.old), failedOf(comparison.new), listCommits ? commitsFailure(comparison.commits) : null, failedOf(result)],
    hasToken,
  )
  return (
    <section className="section comparison" data-kind="named" data-result={result.state}>
      <h2>{TITLE}</h2>
      <div className="section-note">
        <p>{OLD_CHOICE_USE}</p>
        <p>
          {selection.old === 'none'
            ? METHOD_NO_OLD
            : methodText(baseBranch ?? null).map((part) =>
                typeof part === 'string' ? (
                  part
                ) : (
                  <code key="branch" className="branch" title={BRANCH_MEANS}>
                    {part.branch}
                  </code>
                ),
              )}
        </p>
      </div>
      <div className="versions">
        <div className="version-line" data-side="old" data-state={comparison.old.state}>
          <span className="version-name">{OLD}</span>
          <OldSelect selection={selection} choices={comparison.oldChoices} onSelectOld={onSelectOld} />
          <VersionFacts
            pr={pr}
            head={selection.old}
            view={comparison.old}
            hasToken={hasToken}
            printFailure={printOld}
            onRetry={onRetry}
          />
        </div>
        <div className="version-line" data-side="new" data-state={comparison.new.state}>
          <span className="version-name">{NEW}</span>
          <span className="version-head">{commitLink(pr, selection.new.sha, headChoiceText(selection.new))}</span>
          <VersionFacts
            pr={pr}
            head={selection.new}
            view={comparison.new}
            hasToken={hasToken}
            printFailure={printNew}
            onRetry={onRetry}
          />
        </div>
      </div>
      {listCommits ? (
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
      <section className="files">
        <div className="files-head">
          <h2>{FILES_TITLE}</h2>
          <ViewSwitch view={view} words={sides} onSelectView={onDefault} />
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
    </section>
  )
}
