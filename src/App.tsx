import { useSyncExternalStore, type ReactNode } from 'react'
import type {
  CommitCheck,
  CommitsView,
  ComparisonView,
  Failure,
  FetchState,
  PullView,
  ResultView,
  Session,
  VersionView,
  View,
} from './app/types.ts'
import { ComparisonSection } from './app/components/ComparisonSection.tsx'
import EntryForm from './app/components/EntryForm.tsx'
import { PageNav } from './app/components/PageNav.tsx'
import PushesSection from './app/components/PushesSection.tsx'
import RecentList from './app/components/RecentList.tsx'
import { listsCommits, sectionsOf } from './app/components/sections.ts'
import { unreachable } from './app/components/format.ts'
import { NEEDS_TOKEN, commitsFailure, failureText, printedOnce } from './app/components/text.ts'
import type { FailedPart } from './app/components/text.ts'

function documentTitle(pull: PullView): string {
  if (pull.kind !== 'pull') return 'sherlook'
  const { owner, name } = pull.pr.repo
  const title = pull.history.shown === null ? '' : ` ${pull.history.shown.snapshot.title}`
  return `+- ${owner}/${name}#${pull.pr.number}${title} — sherlook`
}

function fieldText(pull: PullView): string {
  switch (pull.kind) {
    case 'none':
      return ''
    case 'invalid':
      return pull.text
    case 'pull':
      return pull.url
    default:
      return unreachable(pull, '')
  }
}

type Stateful = FetchState | VersionView | ResultView | CommitsView | CommitCheck

function failureOf(state: Stateful): Failure | null {
  return state.state === 'failed' ? state.failure : null
}

function comparisonFailures(comparison: ComparisonView | null): readonly (Failure | null)[] {
  if (comparison === null || comparison.kind !== 'named') return []
  const { commits } = comparison
  const checks = commits.state === 'ready' ? commits.checks : []
  return [comparison.old, comparison.new, comparison.result, commits, ...checks].map(failureOf)
}

/// Which parts of the pair print their failure. A failure that several parts
/// share is printed by the first of them in page order, the pull request's
/// own fetch first; the others say only that they are not loaded.
function printing(pull: PullView, hasToken: boolean): { old: boolean; new: boolean; list: boolean; result: boolean } {
  const comparison = pull.kind === 'pull' ? pull.comparison : null
  if (pull.kind !== 'pull' || comparison === null || comparison.kind !== 'named') {
    return { old: false, new: false, list: false, result: false }
  }
  const failed = (state: FetchState | VersionView | ResultView): FailedPart | null => (state.state === 'failed' ? state : null)
  const list = listsCommits(comparison) ? commitsFailure(comparison.commits) : null
  const [, old, next, listed, result] = printedOnce(
    [failed(pull.history.fetch), failed(comparison.old), failed(comparison.new), list, failed(comparison.result)],
    hasToken,
  )
  return { old, new: next, list: listed, result }
}

/// What stands beside the token field, and nowhere else on the page: a
/// sentence when any request of the page waits for a token or was refused
/// for the one it sent.
function tokenNotice(view: View): string | null {
  const pull = view.pull
  if (pull.kind !== 'pull') return null
  if (pull.history.fetch.state === 'needs-token') return NEEDS_TOKEN
  const failures = [failureOf(pull.history.fetch), ...comparisonFailures(pull.comparison)]
  const refused = failures.find((failure) => failure !== null && failure.kind === 'unauthorized')
  return refused == null ? null : failureText(refused, view.hasToken)
}

/// The page. It draws `session.getView()` and holds no state of its own.
export default function App({ session }: { session: Session }): ReactNode {
  const view = useSyncExternalStore(session.subscribe, session.getView, session.getView)
  const pull = view.pull
  const url = fieldText(pull)
  const prints = printing(pull, view.hasToken)

  return (
    <div className="app">
      <title>{documentTitle(pull)}</title>
      <h1>
        <a href="./">
          <img src="./git.svg" alt="git" className="logo" /> sherlook
        </a>
        <a href="https://github.com/nvartolomei/sherlook" target="_blank" rel="noreferrer" className="ext-link">
          [source]
        </a>
      </h1>
      <p className="description">
        Someone force-pushed a PR and now the diff is 10,000 lines of rebased noise? Sherlook takes the rebase out and
        shows only what actually changed between force pushes.
      </p>

      <EntryForm
        key={url}
        hasToken={view.hasToken}
        url={url}
        invalid={pull.kind === 'invalid'}
        tokenNotice={tokenNotice(view)}
        onToken={session.setToken}
        onOpen={session.openPullRequest}
        onSignOut={session.signOut}
      />

      {pull.kind !== 'pull' && <RecentList recent={view.recent} onOpen={session.openPullRequest} />}

      {pull.kind === 'pull' && <PageNav sections={sectionsOf(pull.comparison)} />}

      {pull.kind === 'pull' && (
        <PushesSection
          pr={pull.pr}
          history={pull.history}
          comparison={pull.comparison}
          hasToken={view.hasToken}
          printOld={prints.old}
          printNew={prints.new}
          onSelectNew={session.selectNew}
          onSelectOld={session.selectOld}
          onRetry={session.retry}
        />
      )}

      {pull.kind === 'pull' && pull.comparison?.kind === 'named' && (
        <ComparisonSection
          pr={pull.pr}
          comparison={pull.comparison}
          branch={pull.history.shown?.snapshot.baseRefName}
          hasToken={view.hasToken}
          printList={prints.list}
          printResult={prints.result}
          onSelectCommit={session.selectCommit}
          onSelectView={session.selectView}
          onLoadView={session.loadView}
          onLoadRowInFull={session.loadRowInFull}
          onCheckCommits={session.checkCommits}
          onRetry={session.retry}
          onLoadLarge={session.loadLarge}
        />
      )}

      <footer className="footer">
        Git Logo by{' '}
        <a href="https://twitter.com/jasonlong" target="_blank" rel="noreferrer" className="ext-link">
          [Jason Long]
        </a>
        ,{' '}
        <a href="https://creativecommons.org/licenses/by/3.0/" target="_blank" rel="noreferrer" className="ext-link">
          [CC BY 3.0]
        </a>
      </footer>
    </div>
  )
}
