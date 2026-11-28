/// The store behind the page: the state, the requests in flight, and the
/// loop that makes the second follow the first.
///
///   action, Back, answer, timer
///        |
///        v
///   state changes --> reconcile: needs(URL) against the state
///        ^              | abort and drop what runs and is not needed
///        |              | start what is needed and missing, or due again
///        |              | then a few of the rows and views asked for and
///        |              |   of the commit checks, once the page's own
///        |              |   requests have ended
///        |              | replaceState the defaults of a fetched history
///        |              v
///        +---------- request: writes under its own key, while it is
///                    still the request registered for that key
///
/// Everything the page shows is `deriveView(state)`; nothing here holds a
/// result outside the state.

import type { CompareInput, CompareObserver, Sources } from '../core/types.ts'
import type { EpochMs } from '../github/types.ts'
import type { ComparisonNeed, Need } from './needs.ts'
import {
  createResolver,
  due,
  dueExtra,
  extraNeeds,
  fullRowNeed,
  namedUrl,
  needs,
  nextRetry,
  pageComparisons,
  prefetchLookups,
  resolvedUrl,
  shownSides,
  slotId,
  stale,
  viewsCompared,
} from './needs.ts'
import type { Slot, State } from './state.ts'
import {
  cachedRead,
  comparisonDone,
  comparisonFailed,
  comparisonPlanned,
  comparisonRow,
  comparisonWalked,
  dropped,
  failed,
  failureOf,
  fullRowSettled,
  initialState,
  pullKey,
  pullSettled,
  rangeSettled,
  retried,
  signedOut,
  slotStatus,
  started,
  trimmed,
  versionSettled,
  withChecksAsked,
  withExempt,
  withRecent,
  withRowAsked,
  withShown,
  withSidesShown,
  withToken,
  withUrl,
  withViewAsked,
} from './state.ts'
import type { Failure, HistoryRowView, Session, SessionDeps, UrlState } from './types.ts'
import { formatLocation, parseLocation, parsePullRequestUrl, pullRequestUrl } from './url.ts'
import { createDeriveView } from './view.ts'

const DEFAULT = { kind: 'default' } as const
const ABSENT = { kind: 'absent' } as const
// What a new pair starts with: no focus, and the interdiff.
const WHOLE = { only: ABSENT, onlyOld: ABSENT, view: 'interdiff' } as const

/// The failure to store for a rejection. An abort the session did not ask
/// for is a defect: 'aborted' is never stored.
function storedFailure(error: unknown): Failure {
  const failure = failureOf(error)
  return failure.kind === 'aborted' ? { kind: 'internal', message: 'a request was aborted unasked' } : failure
}

function slotFailed(state: State, need: Exclude<Need, { kind: 'cached' }>, failure: Failure, now: EpochMs): State {
  switch (need.kind) {
    case 'pull':
      return pullSettled(state, need.key, failed(failure, now))
    case 'range':
      return rangeSettled(state, need.key, failed(failure, now))
    case 'version':
      return versionSettled(state, need.key, failed(failure, now))
    case 'comparison':
      return comparisonFailed(state, need.key, failure, now)
    case 'full':
      return fullRowSettled(state, need.key, failed(failure, now))
  }
}

/// The session over the given modules, browser and clock. It reads the
/// address bar and starts what its URL needs before it returns.
export function createSession(deps: SessionDeps): Session {
  const { core, github, navigation, settings, timers } = deps
  const resolve = createResolver(deps)
  const deriveView = createDeriveView(deps, resolve)
  const readUrl = () => parseLocation(navigation.search(), core.commitSha)

  let state = initialState(readUrl(), settings.token(), settings.recent())
  // The request in flight for each slot, by `slotId`. A request may write
  // only while its own controller is the one registered: after an abort,
  // and after a later request took the same key, it finds another or none.
  const requests = new Map<string, AbortController>()
  const listeners = new Set<() => void>()
  let announced = deriveView(state)
  let announcing = false
  let reconciling = false
  let reconcileAgain = false
  let disposed = false
  let retryTimer: { readonly time: number; readonly cancel: () => void } | null = null
  // Settles when no `forget` is under way; a cache read waits for it.
  let cacheIdle: Promise<void> = Promise.resolve()
  // The client's calls that have not ended. An abort stops a call at its
  // next network step: one that already holds its answer goes on, and
  // writes it to the cache.
  const calls = new Set<Promise<unknown>>()
  const tracked = <T>(call: Promise<T>): Promise<T> => {
    calls.add(call)
    const ended = () => void calls.delete(call)
    call.then(ended, ended)
    return call
  }

  // Listeners hear once of all the changes of a turn.
  function announce(): void {
    if (announcing) return
    announcing = true
    void Promise.resolve().then(() => {
      announcing = false
      const view = deriveView(state)
      if (view === announced) return
      announced = view
      for (const listener of [...listeners]) listener()
    })
  }

  // The one writer of the address bar. A URL that already matches is not written.
  function navigate(how: 'push' | 'replace', url: UrlState): void {
    const search = formatLocation(url)
    if (disposed || search === navigation.search()) return
    navigation[how](search)
    state = withUrl(state, url)
  }

  function abort(slot: Slot): void {
    const id = slotId(slot)
    requests.get(id)?.abort()
    requests.delete(id)
  }

  function run(need: Need): void {
    const id = slotId(need)
    const controller = new AbortController()
    const { signal } = controller
    requests.set(id, controller)
    const live = () => requests.get(id) === controller
    const report = (change: (current: State) => State) => {
      if (live()) update(change(state))
    }
    const finish = (change: (current: State) => State) => {
      if (!live()) return
      requests.delete(id)
      update(change(state))
    }
    // A throw before the first await is a rejection like any other.
    const request = <T>(start: () => Promise<T>) => new Promise<T>((settle) => settle(start()))

    if (need.kind === 'cached') {
      const read = (snapshot: Awaited<ReturnType<typeof github.cachedPullRequest>>) =>
        finish((current) => cachedRead(current, need.key, snapshot))
      void cacheIdle.then(() => github.cachedPullRequest(need.pr)).then(read, () => read(null))
      return
    }
    const reject = (error: unknown) =>
      finish((current) => slotFailed(current, need, storedFailure(error), timers.now()))
    switch (need.kind) {
      case 'pull':
        void request(() => tracked(github.pullRequest(need.pr, signal))).then((snapshot) => {
          const { recent } = state
          finish((current) => {
            const fetched = pullSettled(current, need.key, { state: 'ready', value: snapshot })
            return withRecent(fetched, { url: pullRequestUrl(need.pr), title: snapshot.title })
          })
          if (state.recent !== recent) settings.setRecent(state.recent)
        }, reject)
        return
      case 'range':
        void request(() => tracked(github.mergeBase(need.repo, need.tip, need.head, signal))).then(
          (value) => finish((current) => rangeSettled(current, need.key, { state: 'ready', value })),
          reject,
        )
        return
      case 'version':
        void request(() => tracked(github.version(need.repo, need.tip, need.head, signal))).then(
          (value) => finish((current) => versionSettled(current, need.key, { state: 'ready', value })),
          reject,
        )
        return
      case 'comparison': {
        const observer: CompareObserver = {
          walked: (listings) => report((current) => comparisonWalked(current, need.key, listings)),
          planned: (rows) => report((current) => comparisonPlanned(current, need.key, rows)),
          row: (index, row) => report((current) => comparisonRow(current, need.key, index, row)),
        }
        void request(() => {
          const { input, sources } = comparing(need, signal)
          return core.compare(input, sources, observer)
        }).then((outcome) => finish((current) => comparisonDone(current, need.key, outcome)), reject)
        return
      }
      case 'full':
        void request(() => {
          const { input, sources } = comparing(need.comparison, signal)
          return core.rowInFull(input, sources, need.row)
        }).then((row) => finish((current) => fullRowSettled(current, need.key, { state: 'ready', value: row })), reject)
    }
  }

  // The input and sources of a comparison, its requests under `signal`.
  function comparing(need: ComparisonNeed, signal: AbortSignal): { input: CompareInput; sources: Sources } {
    const trees = github.trees(need.repo, signal, prefetchLookups(need))
    const blobs = github.blobs(need.repo, signal)
    const sources: Sources = {
      trees: { listTrees: (lookups) => tracked(trees.listTrees(lookups)) },
      blobs: { getBlobs: (requests) => tracked(blobs.getBlobs(requests)) },
    }
    const limits = { maxBlobBytes: deps.maxBlobBytes, exempt: need.exempt }
    const upstream = () => tracked(github.renamesBetween(need.repo, need.old.base, need.new.base, signal))
    return { input: { old: need.old, new: need.new, renames: { ...need.renames, upstream }, limits }, sources }
  }

  function scheduleRetry(time: number | null): void {
    if (retryTimer?.time === time) return
    retryTimer?.cancel()
    retryTimer =
      time === null
        ? null
        : {
            time,
            cancel: timers.at(time, () => {
              retryTimer = null
              settle()
            }),
          }
  }

  // One pass brings the requests in line with the URL. A change made while
  // a pass runs (an observer called before `compare` returns) asks for another.
  function reconcile(): void {
    if (reconciling) {
      reconcileAgain = true
      return
    }
    reconciling = true
    try {
      do {
        reconcileAgain = false
        state = withSidesShown(state, shownSides(resolve(state)))
        const own = needs(resolve(state))
        const extra = extraNeeds(resolve(state))
        const all = [...own, ...extra]
        for (const slot of stale(state, all)) {
          abort(slot)
          state = dropped(state, slot)
        }
        state = trimmed(pageComparisons(resolve(state)).reduce(withShown, state), all)
        const start = (need: Need) => {
          state = started(dropped(state, need), need)
          run(need)
        }
        due(state, own, timers.now()).forEach(start)
        dueExtra(state, own, extra, timers.now()).forEach(start)
        const url = resolvedUrl(resolve(state))
        if (url) navigate('replace', url)
        scheduleRetry(nextRetry(state, all, timers.now()))
      } while (reconcileAgain)
    } finally {
      reconciling = false
    }
  }

  function settle(): void {
    if (disposed) return
    reconcile()
    announce()
  }

  function update(next: State): void {
    if (disposed || next === state) return
    state = next
    settle()
  }

  // Everything the page asks for: its own requests, then the others.
  const wanted = (current: State) => [...needs(resolve(current)), ...extraNeeds(resolve(current))]

  // The pair the URL names, and the URL that names both its heads: what a
  // choice made on the page changes one part of. Null when it names none.
  const shownPair = () => {
    const resolution = resolve(state)
    const url = namedUrl(resolution)
    return url && resolution.kind === 'pull' && resolution.pair?.kind === 'named' ? { url, pair: resolution.pair } : null
  }

  // The rows of the history as the page draws them, with what is enabled.
  const shownRows = (): readonly HistoryRowView[] => {
    const { pull } = deriveView(state)
    return pull.kind === 'pull' ? (pull.history.shown?.rows ?? []) : []
  }

  const stopListening = navigation.listen(() => update(withUrl(state, readUrl())))
  reconcile()

  return {
    subscribe(listener) {
      // Two subscriptions of one function are two entries.
      const entry = () => listener()
      listeners.add(entry)
      return () => {
        listeners.delete(entry)
      }
    },
    getView: () => deriveView(state),
    openPullRequest(text) {
      const pr = parsePullRequestUrl(text)
      if (!pr) return false
      const slot: Slot = { kind: 'pull', key: pullKey(pr) }
      // Only another pull request is a choice. The one the URL names keeps
      // the comparison the URL names, and is fetched again.
      const { pull } = state.url
      if (pull.kind !== 'pull' || pullKey(pull.pr) !== slot.key) {
        navigate('push', { pull: { kind: 'pull', pr }, commit: DEFAULT, base: DEFAULT, ...WHOLE })
      }
      // A fetch in flight serves this call; any other answer is asked again.
      if (slotStatus(state, slot).state !== 'loading') state = dropped(state, slot)
      settle()
      return true
    },
    selectNew(sha) {
      const shown = shownPair()
      const rows = shownRows()
      const at = rows.findLastIndex((view) => view.row.sha === sha)
      if (!shown || at < 0 || !rows[at].enabled) return
      const { old } = shown.pair.selection
      const moved = old !== 'none' && old.row !== null && old.row >= at
      const before = rows.slice(0, at).findLast((view) => view.enabled && view.row.sha !== sha)?.row.sha ?? null
      const base: UrlState['base'] = !moved ? shown.url.base : before === null ? { kind: 'none' } : { kind: 'sha', sha: before }
      navigate('push', { ...shown.url, commit: { kind: 'sha', sha }, base, ...WHOLE })
      settle()
    },
    selectOld(old) {
      const shown = shownPair()
      if (!shown) return
      const rows = shownRows()
      const at = old === 'none' ? -1 : rows.findLastIndex((view) => view.row.sha === old)
      const { new: next } = shown.pair.selection
      const moved = at >= 0 && next.row !== null && next.row <= at
      const after = moved ? (rows.slice(at + 1).find((view) => view.enabled && view.row.sha !== old)?.row.sha ?? null) : null
      if (moved && after === null) return
      const commit: UrlState['commit'] = after === null ? shown.url.commit : { kind: 'sha', sha: after }
      navigate('push', { ...shown.url, commit, base: old === 'none' ? { kind: 'none' } : { kind: 'sha', sha: old }, ...WHOLE })
      settle()
    },
    selectCommit(index) {
      const shown = shownPair()
      if (!shown) return
      const line = index === null ? null : shown.pair.lines?.pairs[index]
      if (line === undefined || (line === null && shown.pair.focus === null)) return
      navigate('push', {
        ...shown.url,
        only: line && line.kind !== 'dropped' ? { kind: 'sha', sha: line.new.sha } : ABSENT,
        onlyOld: line && line.kind !== 'added' ? { kind: 'sha', sha: line.old.sha } : ABSENT,
      })
      settle()
    },
    selectView(view) {
      const shown = shownPair()
      if (!shown?.pair.view.available.includes(view) || shown.pair.view.shown === view) return
      navigate('push', { ...shown.url, view })
      settle()
    },
    loadView(view) {
      const shown = shownPair()
      if (shown?.pair.view.available.includes(view)) update(withViewAsked(state, shown.pair.sides, view))
    },
    loadRowInFull(view, key) {
      const shown = shownPair()
      const compared = shown && viewsCompared(shown.pair).find((one) => one.view === view)?.compared
      if (shown && fullRowNeed(compared ?? null, key)) update(withRowAsked(state, shown.pair.sides, view, key))
    },
    checkCommits() {
      const lines = shownPair()?.pair.lines
      if (lines) update(withChecksAsked(state, lines.key))
    },
    setToken(text) {
      const token = text.trim()
      if (token === '' || disposed) return
      settings.setToken(token)
      // Every request in flight was sent with the token before.
      for (const slot of stale(state, [])) abort(slot)
      update(withToken(state, token))
    },
    signOut() {
      if (disposed) return
      for (const controller of requests.values()) controller.abort()
      requests.clear()
      settings.setToken(null)
      settings.setRecent([])
      const ignore = () => {}
      // What an aborted call writes when it ends would stay in the cache:
      // it is emptied now, and again when the calls open now have ended.
      const open = [...calls]
      const emptied = [github.forget()]
      if (open.length > 0) emptied.push(Promise.allSettled(open).then(() => github.forget()))
      cacheIdle = Promise.all([cacheIdle, ...emptied]).then(ignore, ignore)
      update(signedOut(state))
    },
    retry: () => update(retried(state, wanted(state))),
    loadLarge: (oids) => update(withExempt(state, oids)),
    dispose() {
      disposed = true
      stopListening()
      for (const controller of requests.values()) controller.abort()
      requests.clear()
      retryTimer?.cancel()
      retryTimer = null
      listeners.clear()
    },
  }
}
