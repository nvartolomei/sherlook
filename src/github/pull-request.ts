import type { CommitSha } from '../core/types.ts'
import type { Shelf } from './cache.ts'
import type { Context } from './context.ts'
import { failureOf } from './errors.ts'
import { PULL_REQUEST } from './queries.ts'
import { nextCursor } from './request.ts'
import * as need from './shape.ts'
import type { Ids } from './shape.ts'
import type {
  ActivityEntry,
  ActivityLog,
  EpochMs,
  GitHubFailure,
  PullRef,
  PullRequestSnapshot,
  RepoRef,
  TimelineEvent,
} from './types.ts'

const ACTIVITY_PER_PAGE = 100
const ACTIVITY_PAGES = 10
/// 10,000 events of the kinds asked for. A timeline that goes on past this
/// is refused, not cut: its newest base events decide the bases.
const TIMELINE_PAGES = 100

const STATES = ['OPEN', 'CLOSED', 'MERGED'] as const
const ZERO_ID = /^0{40}$/

const ACTIVITY_KINDS: ReadonlyMap<string, ActivityEntry['kind']> = new Map([
  ['branch_creation', 'created'],
  ['push', 'push'],
  ['force_push', 'force-push'],
  ['pr_merge', 'merge'],
  ['merge_queue_merge', 'merge'],
  ['branch_deletion', 'deleted'],
])

function pullKey(pr: PullRef): string {
  return `${pr.repo.owner}/${pr.repo.name}#${pr.number}`
}

function login(actor: unknown): string | null {
  return need.nullable(actor, (value) => need.string(need.record(value).login))
}

/// The commit of a force-push event; null once GitHub has collected it.
function commitOf(ids: Ids, commit: unknown): CommitSha | null {
  return need.nullable(commit, (value) => need.commitSha(ids, need.record(value).oid))
}

function readEvent(ids: Ids, value: unknown): TimelineEvent {
  const node = need.record(value)
  const at = need.time(node.createdAt)
  const actor = login(node.actor)
  switch (node.__typename) {
    case 'HeadRefForcePushedEvent':
    case 'BaseRefForcePushedEvent':
      return {
        kind: node.__typename === 'HeadRefForcePushedEvent' ? 'head-force-pushed' : 'base-force-pushed',
        at,
        actor,
        before: commitOf(ids, node.beforeCommit),
        after: commitOf(ids, node.afterCommit),
      }
    case 'BaseRefChangedEvent':
      return {
        kind: 'base-changed',
        at,
        actor,
        from: need.string(node.previousRefName),
        to: need.string(node.currentRefName),
        automatic: false,
      }
    case 'ClosedEvent':
      return { kind: 'closed', at, actor }
    case 'ReopenedEvent':
      return { kind: 'reopened', at, actor }
    case 'AutomaticBaseChangeSucceededEvent':
      return {
        kind: 'base-changed',
        at,
        actor,
        from: need.string(node.oldBase),
        to: need.string(node.newBase),
        automatic: true,
      }
    default:
      throw need.malformed()
  }
}

/// Every timeline page, oldest first. Ends on the page that has no next page;
/// a cursor asked before, or more pages than the limit, is refused.
async function loadTimeline(
  context: Context,
  pr: PullRef,
  signal: AbortSignal | undefined,
): Promise<{ readonly node: Readonly<Record<string, unknown>>; readonly events: TimelineEvent[] }> {
  const events: TimelineEvent[] = []
  const asked = new Set<string>()
  let cursor: string | null = null
  for (let page = 1; ; page++) {
    const answer = await context.transport.graphql(
      PULL_REQUEST,
      { owner: pr.repo.owner, name: pr.repo.name, number: pr.number, cursor },
      signal,
    )
    if (answer.errors.length > 0) throw answer.failure(answer.errors)
    const node = need.record(need.record(answer.data.repository).pullRequest)
    const timeline = need.record(node.timelineItems)
    for (const item of need.list(timeline.nodes)) events.push(readEvent(context.ids, item))
    const pageInfo = need.record(timeline.pageInfo)
    if (!need.flag(pageInfo.hasNextPage)) return { node, events }
    cursor = need.string(pageInfo.endCursor)
    if (page === TIMELINE_PAGES || asked.has(cursor)) throw need.malformed()
    asked.add(cursor)
  }
}

function readActivity(ids: Ids, value: unknown): ActivityEntry {
  const entry = need.record(value)
  const commit = (id: unknown) => (ZERO_ID.test(need.string(id)) ? null : need.commitSha(ids, id))
  return {
    kind: ACTIVITY_KINDS.get(need.string(entry.activity_type)) ?? 'push',
    before: commit(entry.before),
    after: commit(entry.after),
    at: need.time(entry.timestamp),
    actor: login(entry.actor),
  }
}

/// GitHub has said this token cannot have the log, as opposed to a failure
/// that says nothing about the log.
function refusesLog(failure: GitHubFailure): boolean {
  return (
    failure.kind === 'forbidden' ||
    failure.kind === 'not-found' ||
    (failure.kind === 'http' && failure.status >= 400 && failure.status <= 499)
  )
}

/// How far a log was read. `entries` are in the order GitHub gave them,
/// newest first.
type LogRead =
  /// `reached` held after a page, the log ended, or the page limit was hit.
  | { readonly end: 'reached' | 'exhausted' | 'limit'; readonly entries: ActivityEntry[] }
  /// Page `page` failed with `error`, whose failure is `failure`.
  | {
      readonly end: 'failed'
      readonly entries: ActivityEntry[]
      readonly page: number
      readonly failure: GitHubFailure
      readonly error: unknown
    }

/// A branch's activity log, read page by page until `reached` holds for the
/// entries so far. An abort rejects; any other failure is in the result.
async function readLog(
  context: Context,
  repo: RepoRef,
  branch: string,
  reached: (entries: readonly ActivityEntry[]) => boolean,
  signal: AbortSignal | undefined,
): Promise<LogRead> {
  const entries: ActivityEntry[] = []
  const asked = new Set<string>()
  let cursor: string | null = null
  for (let page = 1; ; page++) {
    let next: string | null
    try {
      const { body, headers } = await context.transport.json({
        segments: ['repos', repo.owner, repo.name, 'activity'],
        query: [
          ['ref', `refs/heads/${branch}`],
          ['per_page', String(ACTIVITY_PER_PAGE)],
          ...(cursor === null ? [] : [['after', cursor] as const]),
        ],
        signal,
        // GitHub lets the browser reuse this answer for 60 seconds. A log
        // older than the pull request read beside it lacks the newest head.
        cache: 'no-store',
      })
      const received = need.list(body).map((value) => readActivity(context.ids, value))
      // The page's own URL is never taken from the header: only the cursor is.
      next = nextCursor(headers.get('link'))
      if (next !== null && asked.has(next)) throw need.malformed()
      entries.push(...received)
    } catch (error) {
      const failure = failureOf(error)
      if (failure === null || failure.kind === 'aborted') throw error
      return { end: 'failed', entries, page, failure, error }
    }
    if (reached(entries)) return { end: 'reached', entries }
    if (next === null) return { end: 'exhausted', entries }
    if (page === ACTIVITY_PAGES) return { end: 'limit', entries }
    asked.add(next)
    cursor = next
  }
}

const since = (at: EpochMs) => (entries: readonly ActivityEntry[]) => entries.some((entry) => entry.at <= at)

/// The head branch's log, read back to the first page that holds an entry
/// at or before the pull request's creation.
async function loadActivity(
  context: Context,
  head: RepoRef | null,
  branch: string,
  createdAt: EpochMs,
  signal: AbortSignal | undefined,
): Promise<ActivityLog> {
  if (head === null) return { status: 'unavailable', failure: null }
  const read = await readLog(context, head, branch, since(createdAt), signal)
  if (read.end === 'limit') return { status: 'partial', entries: read.entries, failure: null }
  if (read.end !== 'failed') return { status: 'complete', entries: read.entries }
  if (read.page > 1) return { status: 'partial', entries: read.entries, failure: read.failure }
  if (refusesLog(read.failure)) return { status: 'unavailable', failure: read.failure }
  throw read.error
}

/// The tip a branch had at `at`: what the newest entry of its log at or
/// before `at` left there. Null when the log does not say: the branch was
/// deleted then, the log does not go back that far, or it cannot be read.
/// A first page that fails for a reason that says nothing about the log rejects.
async function tipAt(
  context: Context,
  repo: RepoRef,
  branch: string,
  at: EpochMs,
  signal: AbortSignal | undefined,
): Promise<CommitSha | null> {
  const read = await readLog(context, repo, branch, since(at), signal)
  if (read.end === 'failed' && read.page === 1 && !refusesLog(read.failure)) throw read.error
  if (read.end !== 'reached') return null
  const before = read.entries.filter((entry) => entry.at <= at)
  return before.reduce((newest, entry) => (entry.at > newest.at ? entry : newest), before[0]).after
}

/// The branches the pull request targeted before, each with the tip it had
/// when the pull request last left it. The tip comes from the branch's log
/// and not from where the branch points now: a branch that has since taken
/// in the pull request's commits would make every head look merged.
///
/// `known` are the targets of the snapshot stored last. A tip it holds for
/// the same moment is not read again: what a branch held then does not
/// change. A null one is read again, since the log may answer this time.
async function loadEarlierTargets(
  context: Context,
  pr: PullRef,
  events: readonly TimelineEvent[],
  baseRefName: string,
  known: PullRequestSnapshot['earlierTargets'],
  signal: AbortSignal | undefined,
): Promise<PullRequestSnapshot['earlierTargets']> {
  const left = new Map<string, EpochMs>()
  for (const event of events) if (event.kind === 'base-changed') left.set(event.from, event.at)
  left.delete(baseRefName)
  const targets: { name: string; tip: CommitSha | null; leftAt: EpochMs }[] = []
  for (const [name, leftAt] of left) {
    const read = known.find((target) => target.name === name && target.leftAt === leftAt)?.tip ?? null
    targets.push({ name, tip: read ?? (await tipAt(context, pr.repo, name, leftAt, signal)), leftAt })
  }
  return targets
}

/// The pull request from the network, with every timeline page, the head
/// branch's activity log and, if it was retargeted, the tips the earlier
/// targets had then. The snapshot is stored under the pull request's own name.
export async function loadPullRequest(
  context: Context,
  pr: PullRef,
  signal?: AbortSignal,
): Promise<PullRequestSnapshot> {
  const { ids } = context
  const { node, events } = await loadTimeline(context, pr, signal)
  const stored = await cachedPullRequest(context, pr)
  const createdAt = need.time(node.createdAt)
  const baseRefName = need.string(node.baseRefName)
  const headRefName = need.string(node.headRefName)
  const headRepository = need.nullable(node.headRepository, (value): RepoRef => {
    const repository = need.record(value)
    return { owner: need.string(need.record(repository.owner).login), name: need.string(repository.name) }
  })
  const snapshot: PullRequestSnapshot = {
    pr: { repo: { owner: pr.repo.owner, name: pr.repo.name }, number: pr.number },
    title: need.string(node.title),
    author: login(node.author),
    state: need.oneOf(node.state, STATES),
    createdAt,
    closedAt: need.nullable(node.closedAt, need.time),
    mergedAt: need.nullable(node.mergedAt, need.time),
    baseRefName,
    baseRefOid: need.commitSha(ids, node.baseRefOid),
    headRefName,
    headRefOid: need.commitSha(ids, node.headRefOid),
    headRepository,
    commitCount: need.count(need.record(node.commits).totalCount),
    events,
    activity: await loadActivity(context, headRepository, headRefName, createdAt, signal),
    earlierTargets: await loadEarlierTargets(context, pr, events, baseRefName, stored?.earlierTargets ?? [], signal),
    fetchedAt: context.now(),
  }
  context.cache.write(pullShelf(ids), [[pullKey(pr), snapshot]])
  return snapshot
}

/// The snapshot last stored for the pull request, or null. Never rejects.
export async function cachedPullRequest(context: Context, pr: PullRef): Promise<PullRequestSnapshot | null> {
  const [snapshot] = await context.cache.read(pullShelf(context.ids), [pullKey(pr)])
  return snapshot !== undefined && pullKey(snapshot.pr) === pullKey(pr) ? snapshot : null
}

// ---------------------------------------------------------------------------
// The stored snapshot. A snapshot is plain data and is stored as it is; what
// comes back is read field by field, so an entry of any other shape is a miss.

function storedRepo(value: unknown): RepoRef {
  const repo = need.record(value)
  return { owner: need.string(repo.owner), name: need.string(repo.name) }
}

function storedFailure(value: unknown): GitHubFailure {
  const failure = need.record(value)
  const kind = need.oneOf(failure.kind, [
    'unauthorized',
    'sso',
    'rate-limited',
    'forbidden',
    'not-found',
    'network',
    'http',
    'graphql',
    'malformed',
    'aborted',
  ])
  switch (kind) {
    case 'rate-limited':
      return { kind, resetAt: need.nullable(failure.resetAt, need.number) }
    case 'http':
      return { kind, status: need.number(failure.status) }
    case 'graphql':
      return { kind, messages: need.list(failure.messages).map(need.string) }
    default:
      return { kind }
  }
}

function storedEvent(ids: Ids, value: unknown): TimelineEvent {
  const event = need.record(value)
  const kind = need.oneOf(event.kind, ['head-force-pushed', 'base-force-pushed', 'base-changed', 'closed', 'reopened'])
  const at = need.number(event.at)
  const actor = need.nullable(event.actor, need.string)
  if (kind === 'closed' || kind === 'reopened') return { kind, at, actor }
  if (kind === 'base-changed') {
    return {
      kind,
      at,
      actor,
      from: need.string(event.from),
      to: need.string(event.to),
      automatic: need.flag(event.automatic),
    }
  }
  const commit = (id: unknown) => need.nullable(id, (sha) => need.commitSha(ids, sha))
  return { kind, at, actor, before: commit(event.before), after: commit(event.after) }
}

function storedActivity(ids: Ids, value: unknown): ActivityLog {
  const log = need.record(value)
  const status = need.oneOf(log.status, ['complete', 'partial', 'unavailable'])
  if (status === 'unavailable') return { status, failure: need.nullable(log.failure, storedFailure) }
  const commit = (id: unknown) => need.nullable(id, (sha) => need.commitSha(ids, sha))
  const entries = need.list(log.entries).map((item): ActivityEntry => {
    const entry = need.record(item)
    return {
      kind: need.oneOf(entry.kind, ['created', 'push', 'force-push', 'merge', 'deleted']),
      before: commit(entry.before),
      after: commit(entry.after),
      at: need.number(entry.at),
      actor: need.nullable(entry.actor, need.string),
    }
  })
  return status === 'complete'
    ? { status, entries }
    : { status, entries, failure: need.nullable(log.failure, storedFailure) }
}

function pullShelf(ids: Ids): Shelf<PullRequestSnapshot> {
  return {
    kind: 'pull',
    encode: (snapshot) => snapshot,
    decode: (stored) => {
      const snapshot = need.record(stored)
      const pr = need.record(snapshot.pr)
      return {
        pr: { repo: storedRepo(pr.repo), number: need.count(pr.number) },
        title: need.string(snapshot.title),
        author: need.nullable(snapshot.author, need.string),
        state: need.oneOf(snapshot.state, STATES),
        createdAt: need.number(snapshot.createdAt),
        closedAt: need.nullable(snapshot.closedAt, need.number),
        mergedAt: need.nullable(snapshot.mergedAt, need.number),
        baseRefName: need.string(snapshot.baseRefName),
        baseRefOid: need.commitSha(ids, snapshot.baseRefOid),
        headRefName: need.string(snapshot.headRefName),
        headRefOid: need.commitSha(ids, snapshot.headRefOid),
        headRepository: need.nullable(snapshot.headRepository, storedRepo),
        commitCount: need.count(snapshot.commitCount),
        events: need.list(snapshot.events).map((event) => storedEvent(ids, event)),
        activity: storedActivity(ids, snapshot.activity),
        earlierTargets: need.list(snapshot.earlierTargets).map((value) => {
          const target = need.record(value)
          return {
            name: need.string(target.name),
            tip: need.nullable(target.tip, (sha) => need.commitSha(ids, sha)),
            leftAt: need.number(target.leftAt),
          }
        }),
        fetchedAt: need.number(snapshot.fetchedAt),
      }
    },
  }
}
