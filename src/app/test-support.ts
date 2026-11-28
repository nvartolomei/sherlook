/// Test support for the session group: small stand-ins for the core and
/// history functions the session is handed, and builders of the data it
/// stores. Nothing in the app imports this file.

import type {
  CommitInfo,
  CommitRole,
  CommitSha,
  Comparison,
  Core,
  ObjectId,
  PlannedRow,
  Row,
  RowStatus,
} from '../core/types.ts'
import type {
  PullRef,
  PullRequestSnapshot,
  RangeAnswer,
  RepoRef,
  VersionAnswer,
  VersionMeta,
} from '../github/types.ts'
import type { HeadRow, HistoryModule } from '../history/types.ts'
import type { Derivers, Need, Resolution } from './needs.ts'
import { extraNeeds, createResolver, due, dueExtra, needs, slotId } from './needs.ts'
import type { State } from './state.ts'
import { cachedRead, comparisonDone, fullRowSettled, pullSettled, rangeSettled, started, versionSettled } from './state.ts'

/// A commit id made of one hex digit, so a failing test prints readable ids.
export function sha(digit: string): CommitSha {
  return digit.repeat(40) as CommitSha
}

/// A blob or tree id made of one hex digit.
export function oid(digit: string): ObjectId {
  return digit.repeat(40) as ObjectId
}

export const REPO: RepoRef = { owner: 'example', name: 'repo' }
export const PR: PullRef = { repo: REPO, number: 7 }

/// A snapshot whose branch pointed at `heads` in turn, a null being a
/// collected commit; the last one is the current head. The stand-in history
/// reads the heads back from the activity log, one 'push' entry each.
export function snapshot(
  heads: readonly (CommitSha | null)[],
  overrides: Partial<PullRequestSnapshot> = {},
): PullRequestSnapshot {
  const current = heads.at(-1)
  if (!current) throw new Error('snapshot: the last head must have a SHA')
  return {
    pr: PR,
    title: 'A pull request',
    author: 'someone',
    state: 'OPEN',
    createdAt: 1000,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: sha('0'),
    headRefName: 'topic',
    headRefOid: current,
    headRepository: REPO,
    commitCount: 1,
    events: [],
    activity: {
      status: 'complete',
      entries: heads.map((after, i) => ({ kind: 'push', before: null, after, at: 2000 + i, actor: 'someone' })),
    },
    earlierTargets: [],
    fetchedAt: 9000,
    ...overrides,
  }
}

/// A stand-in for the history group. One row per activity entry, in the
/// order given. The candidate tips of every head are `baseRefOid` and then
/// the tips of `earlierTargets`, so a snapshot with earlier targets has
/// several candidates. The other two functions follow the contract.
export const fakeHistory: HistoryModule = {
  buildHistory(snap) {
    const entries = snap.activity.status === 'unavailable' ? [] : snap.activity.entries
    const rows: HeadRow[] = entries.map((entry, index) => ({
      index,
      sha: entry.after,
      at: entry.at,
      actor: entry.actor,
      kind: 'push',
    }))
    if (rows.at(-1)?.sha !== snap.headRefOid) {
      rows.push({ index: rows.length, sha: snap.headRefOid, at: null, actor: null, kind: 'inferred' })
    }
    return { rows, items: rows.map((row) => ({ kind: 'row', row })), notes: [] }
  },
  candidateTips(snap) {
    const tips = [snap.baseRefOid, ...snap.earlierTargets.flatMap((target) => target.tip ?? [])]
    return [...new Set(tips)].map((tip, i) => ({ sha: tip, source: i === 0 ? 'pr-base' : 'earlier-target' }))
  },
  chooseBase(head, candidates, answers) {
    if (candidates.some((_, i) => (answers[i] ?? null) === null)) return { kind: 'pending' }
    const found = candidates.flatMap((tip, i) => {
      const answer = answers[i]
      return answer?.kind === 'found' ? [{ tip, answer }] : []
    })
    const best = found.sort((x, y) => x.answer.aheadBy - y.answer.aheadBy)[0]
    if (!best) return { kind: 'unavailable' }
    return {
      kind: 'based',
      version: { base: best.answer.mergeBase, head },
      tip: best.tip,
      ownCommits: best.answer.aheadBy,
      behind: best.answer.behindBy,
    }
  },
  resolvePair(history, named) {
    const choice = (commit: CommitSha) => {
      const row = history.rows.findLastIndex((candidate) => candidate.sha === commit)
      return { sha: commit, row: row < 0 ? null : row }
    }
    const newSha = named.new ?? history.rows.at(-1)?.sha
    if (!newSha) throw new Error('resolvePair: no head to show')
    const next = choice(newSha)
    if (named.old === 'none') return { new: next, old: 'none' }
    if (named.old !== null) return { new: next, old: choice(named.old) }
    const earlier = next.row === null ? [] : history.rows.slice(0, next.row)
    const previous = earlier.findLast((row) => row.sha !== null && row.sha !== next.sha)?.sha
    return { new: next, old: previous ? choice(previous) : 'none' }
  },
}

/// A stand-in for the core functions the session is handed, without
/// `compare`. Commits pair when their author dates are equal.
export const fakeCore: Pick<Core, 'pairCommits' | 'emptyVersion' | 'commitSha'> = {
  pairCommits(old, next) {
    const olds = new Map(old.map((commit) => [commit.authorDate, commit]))
    const news = new Set(next.map((commit) => commit.authorDate))
    return [
      ...next.map((commit) => {
        const twin = olds.get(commit.authorDate)
        if (!twin) return { kind: 'added', new: commit } as const
        const sameTree = twin.tree === commit.tree
        return { kind: 'paired', old: twin, new: commit, reworded: false, messageDiff: [], reordered: false, sameTree } as const
      }),
      ...old.filter((commit) => !news.has(commit.authorDate)).map((commit) => ({ kind: 'dropped', old: commit }) as const),
    ]
  },
  emptyVersion(base) {
    return { base, head: base }
  },
  commitSha(text) {
    return /^[0-9a-f]{40}$/i.test(text) ? (text.toLowerCase() as CommitSha) : null
  },
}

/// A range answer with `ahead` own commits.
export function found(mergeBase: CommitSha, ahead = 1, behind = 0): Extract<RangeAnswer, { kind: 'found' }> {
  return { kind: 'found', mergeBase, aheadBy: ahead, behindBy: behind }
}

/// A commit of a version's list, on top of the commit `parent` when one is given.
export function commit(digit: string, parent?: string): CommitInfo {
  return {
    sha: sha(digit),
    message: `commit ${digit}`,
    authorName: 'Someone',
    authorEmail: 'someone@example.test',
    authorDate: `2026-01-01T00:00:0${digit}Z`,
    tree: oid(digit),
    parents: parent === undefined ? [] : [sha(parent)],
  }
}

/// `original` as a rebase leaves it: another SHA, tree and parent, the same author date.
export function rebased(original: CommitInfo, digit: string, parent: string): CommitInfo {
  return { ...original, sha: sha(digit), tree: oid(digit), parents: [sha(parent)] }
}

/// `count` commits in a row on `base`, the last one `head`; the others get
/// SHAs numbered from `from`. Commit `i` of two rows with different `from`
/// pair: the same author date, another SHA.
export function commitRow(count: number, from: number, base: CommitSha, head: CommitSha): CommitInfo[] {
  const numbered = (n: number) => n.toString(16).padStart(4, '0').repeat(10) as CommitSha
  const shas = Array.from({ length: count }, (_, i) => (i === count - 1 ? head : numbered(from + i)))
  return shas.map((own, i) => ({
    ...commit('0'),
    sha: own,
    message: `commit ${i}`,
    authorDate: `date ${i}`,
    parents: [i === 0 ? base : shas[i - 1]],
  }))
}

/// Version metadata with complete hints and no renames.
export function meta(paths: readonly string[] = [], commits: readonly CommitInfo[] = []): VersionMeta {
  return { renames: { complete: true, previous: new Map() }, paths, commits, olderCommits: 0 }
}

/// A version answer: a range answer with its metadata.
export function versionFound(
  mergeBase: CommitSha,
  ahead = 1,
  data: VersionMeta = meta(),
): Extract<VersionAnswer, { kind: 'found' }> {
  return { ...found(mergeBase, ahead), meta: data }
}

/// The name of a row before its content is read.
export function planned(path: string): PlannedRow {
  return { key: path, path, paths: { base: path, upstream: path, old: path, new: path } }
}

/// A row settled from its entries alone.
export function identicalRow(path: string): Row {
  const entry = { type: 'blob', mode: 0o100644, oid: oid('1') } as const
  return {
    ...planned(path),
    slots: { o: entry, a: entry, u: entry, n: entry },
    labels: [],
    status: 'identical',
    by: 'entry',
  }
}

/// A finished comparison of `rows` at four commits.
export function comparison(commits: Readonly<Record<CommitRole, CommitSha>>, rows: readonly Row[]): Comparison {
  const counts: Record<RowStatus, number> = { identical: 0, changed: 0, conflict: 0, 'not-compared': 0 }
  for (const row of rows) counts[row.status] += 1
  const settled = counts.changed + counts.conflict === 0
  return {
    commits,
    renamesFollowed: true,
    upstreamRenamesFollowed: true,
    rows,
    summary: {
      rows: rows.length,
      counts,
      added: 0,
      addedFromUpstream: 0,
      removed: 0,
      verdict: !settled ? 'differs' : counts['not-compared'] > 0 ? 'equal-where-compared' : 'equal',
    },
  }
}

// ---------------------------------------------------------------------------
// The requests of a page load, answered in place of the session

/// What GitHub would answer.
export interface World {
  readonly snapshot: PullRequestSnapshot
  /// By `range(tip, head)`. A range not listed is not found, unless its tip
  /// is a merge base listed for the same head.
  readonly ranges: Readonly<Record<string, RangeAnswer>>
  /// The rows of every comparison; none by default.
  readonly rows?: readonly Row[]
  /// The commits of a version by its head, oldest first. A version not
  /// listed has one commit, `commit(digit of the head)`. A listed commit
  /// with a parent is also found as the range `parent...commit`.
  readonly commits?: Readonly<Record<string, readonly CommitInfo[]>>
}

/// The name of a range in `World.ranges`.
export function range(tip: CommitSha, head: CommitSha): string {
  return `${tip}...${head}`
}

function versionOf(world: World, need: Extract<Need, { kind: 'range' | 'version' }>): VersionAnswer {
  const ofBase = Object.entries(world.ranges).flatMap(([name, known]) =>
    name.endsWith(`...${need.head}`) && known.kind === 'found' && known.mergeBase === need.tip
      ? [found(need.tip, known.aheadBy)]
      : [],
  )[0]
  const paths = [`${need.head[0]}.txt`]
  const answer = world.ranges[range(need.tip, need.head)] ?? ofBase
  if (answer?.kind === 'found') {
    return { ...answer, meta: meta(paths, world.commits?.[need.head] ?? [commit(need.head[0])]) }
  }
  const listed = Object.values(world.commits ?? {}).flat()
  const alone = listed.find((candidate) => candidate.sha === need.head && candidate.parents[0] === need.tip)
  return alone ? { ...found(need.tip), meta: meta(paths, [alone]) } : { kind: 'not-found' }
}

/// The state after `need` was requested and answered from `world`. The
/// metadata of a version with head `h...` is one path, `h.txt`, and the
/// commits `world` lists for it, or one commit. A row in full is the row
/// of `world` itself.
export function answer(state: State, need: Need, world: World): State {
  const loading = started(state, need)
  switch (need.kind) {
    case 'cached':
      return cachedRead(loading, need.key, null)
    case 'pull':
      return pullSettled(loading, need.key, { state: 'ready', value: world.snapshot })
    case 'range': {
      const value = versionOf(world, need)
      const ranged = value.kind === 'found' ? found(value.mergeBase, value.aheadBy, value.behindBy) : value
      return rangeSettled(loading, need.key, { state: 'ready', value: ranged })
    }
    case 'version':
      return versionSettled(loading, need.key, { state: 'ready', value: versionOf(world, need) })
    case 'comparison': {
      const commits = { b1: need.old.base, h1: need.old.head, b2: need.new.base, h2: need.new.head }
      return comparisonDone(loading, need.key, { kind: 'compared', comparison: comparison(commits, world.rows ?? []) })
    }
    case 'full': {
      const row = world.rows?.find((one) => one.key === need.row) ?? null
      return fullRowSettled(loading, need.key, { state: 'ready', value: row })
    }
  }
}

/// Answers the first due need, again and again, until none is due or
/// `before` says to stop at one: the page's own requests, then those of
/// the commit checks. Returns the requests in the order made. `before`
/// sees each request with the resolution that asked for it.
export function drive(
  start: State,
  world: World,
  deps: Derivers,
  before: (resolution: Resolution, need: Need) => void | 'stop' = () => {},
): { state: State; made: Need[] } {
  const resolve = createResolver(deps)
  const made: Need[] = []
  let state = start
  for (let step = 0; step < 100; step++) {
    const resolution = resolve(state)
    const own = needs(resolution)
    const [next] = [...due(state, own, 0), ...dueExtra(state, own, extraNeeds(resolution), 0)]
    if (!next || before(resolution, next) === 'stop') return { state, made }
    made.push(next)
    state = answer(state, next, world)
  }
  throw new Error(`the needs did not settle:\n${made.map(slotId).join('\n')}`)
}
