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
import HistoryTable from './app/components/HistoryTable.tsx'
import RecentList from './app/components/RecentList.tsx'
import { unreachable } from './app/components/format.ts'
import { NEEDS_TOKEN, failureText } from './app/components/text.ts'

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

      {pull.kind === 'pull' && (
        <HistoryTable
          history={pull.history}
          hasToken={view.hasToken}
          onSelectRow={session.selectRow}
          onRetry={session.retry}
        />
      )}

      {pull.kind === 'pull' && pull.comparison !== null && (
        <ComparisonSection
          key={`${pull.url} ${pull.comparison.kind === 'named' ? pull.comparison.key : ''}`}
          pr={pull.pr}
          comparison={pull.comparison}
          baseBranch={pull.history.shown?.snapshot.baseRefName}
          hasToken={view.hasToken}
          onSelectOld={session.selectOld}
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
