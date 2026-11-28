/// The whole stack (session, history, GitHub client, core) over the fake
/// API and an in-memory repository. Nothing here stands in for a rule: a
/// test fails when any of the four groups breaks what the page shows.

import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import App from '../App.tsx'
import * as core from '../core/index.ts'
import type { CommitSha, CompareInput, Comparison, Delta, Hunk, Row } from '../core/types.ts'
import { createGitHub, createMemoryStore } from '../github/index.ts'
import type { CacheKind, CacheStore, FetchLike, RepoRef } from '../github/types.ts'
import * as history from '../history/index.ts'
import { applyDelta, badAccounting, badLineRefs, changedLines, expectedText } from '../testing/check.ts'
import type { FakeNavigation, FakeTimers } from '../testing/fake-browser.ts'
import { createFakeNavigation, createFakeSettings, createFakeTimers } from '../testing/fake-browser.ts'
import { createFakeGitHub } from '../testing/fake-github.ts'
import { createMemoryRepo, edit, lines } from '../testing/repo.ts'
import type { FakeEndpoint, FakeGitHub, PullRequestFixture } from '../testing/types.ts'
import { CommitList } from './components/CommitList.tsx'
import type { ComparisonSectionProps } from './components/ComparisonSection.tsx'
import { ComparisonSectionBody } from './components/ComparisonSection.tsx'
import { ConflictLines } from './components/ConflictPanel.tsx'
import { elementsOf, escaped, occurrences, random, treeOf } from './components/comparison-test-support.ts'
import { shortSha } from './components/format.ts'
import type { RowViews } from './components/FileList.tsx'
import { CLOSED, entriesOfResult, listsOf, locate, sidesOf } from './components/rows.ts'
import type { RowChoices } from './components/rows.ts'
import {
  FOCUS_PENDING,
  WHOLE,
  checkFound,
  conflictTitle,
  filesMean,
  focusMethod,
  focusTitle,
  pairingText,
  renamesNotFollowedText,
  statusCounts,
} from './components/text.ts'
import { createSession, MAX_BLOB_BYTES, pullRequestUrl } from './index.ts'
import { MIN_RETRY_WAIT_MS } from './state.ts'
import type { ComparisonView, PullView, Session, View, ViewName } from './types.ts'

const handed = vi.hoisted(() => ({ section: null as ReactElement<ComparisonSectionProps> | null }))

// The comparison section is the real one. Each draw of the App also keeps
// the element the App made of it, so a test can press what that draw shows
// with the callbacks the App itself handed over.
vi.mock(import('./components/ComparisonSection.tsx'), async (importOriginal) => {
  const original = await importOriginal()
  const { ComparisonSection } = original
  const kept = (props: ComparisonSectionProps) => (handed.section = createElement(ComparisonSection, props))
  return { ...original, ComparisonSection: kept as unknown as typeof ComparisonSection }
})

// ---------------------------------------------------------------------------
// A pull request shaped like the example: one target branch that moved once,
// a branch pushed three times, files five directories deep, one file over
// 512,000 bytes, and one directory that only the last head has.
//
//   M0 --- M1          main (M1 is the target tip)
//    \      \--- H2    second push: the first, rebased, with one more edit
//     \      \-- H3    third push: adds fresh/big.txt
//      \-- H1          first push

const REPO: RepoRef = { owner: 'example', name: 'repo' }
const PR = { repo: REPO, number: 7 }
const NOW = Date.UTC(2026, 0, 10)
const AUTHOR = { authorName: 'Ada', authorEmail: 'ada@example.test', authorDate: '2026-01-02T03:04:05Z' }
const DEEP = 'a/b/c/d/e/deep.txt'
const BIG = `${lines(60_000, 'a long line of a large file')}`

const repo = createMemoryRepo()
const base = {
  'README.md': '# example\n',
  [DEEP]: lines(40),
  'src/app.txt': lines(30),
  'src/keep.txt': lines(10),
  'docs/guide.txt': lines(20),
}
const upstream = { ...base, 'docs/guide.txt': edit(lines(20), { 3: 'upstream 3\n' }) }
const feature = { [DEEP]: edit(lines(40), { 5: 'author 5\n' }), 'src/app.txt': edit(lines(30), { 10: 'author 10\n' }) }
const reworked = { ...feature, [DEEP]: edit(lines(40), { 5: 'author 5\n', 20: 'author 20\n' }) }

const M0 = repo.add(base, { message: 'start' })
const M1 = repo.add(upstream, { parents: [M0], message: 'upstream work' })
const H1 = repo.add({ ...base, ...feature }, { parents: [M0], message: 'feature', ...AUTHOR })
const H2 = repo.add({ ...upstream, ...reworked }, { parents: [M1], message: 'feature', ...AUTHOR })
const H3 = repo.add({ ...upstream, ...reworked, 'fresh/big.txt': BIG }, { parents: [M1], message: 'feature', ...AUTHOR })

function fixture(heads: readonly CommitSha[], more: Partial<PullRequestFixture> = {}): PullRequestFixture {
  const pushedAt = (index: number) => NOW - (heads.length - index) * 3_600_000
  return {
    pr: PR,
    title: 'A feature',
    author: 'ada',
    state: 'OPEN',
    createdAt: pushedAt(0) + 60_000,
    closedAt: null,
    mergedAt: null,
    baseRefName: 'main',
    baseRefOid: M1,
    headRefName: 'feature',
    headRefOid: heads[heads.length - 1],
    headRepository: REPO,
    commitCount: 1,
    events: heads.slice(1).map((after, index) => ({
      kind: 'head-force-pushed',
      at: pushedAt(index + 1) + 2_000,
      actor: 'ada',
      before: heads[index],
      after,
    })),
    activity: heads.map((after, index) => ({
      kind: index === 0 ? 'created' : 'force-push',
      before: index === 0 ? null : heads[index - 1],
      after,
      at: pushedAt(index),
      actor: 'ada',
    })),
    ...more,
  }
}

// ---------------------------------------------------------------------------
// A page over the fake API

interface Page {
  readonly session: Session
  readonly navigation: FakeNavigation
  readonly timers: FakeTimers
  readonly fake: FakeGitHub
  /// The input of every `core.compare` call the session made, in order.
  readonly compared: readonly CompareInput[]
  /// The key of every `core.rowInFull` call the session made, in order.
  readonly readInFull: readonly string[]
  /// Requests the fake received, by endpoint.
  count(endpoint: FakeEndpoint): number
  /// Answers of this endpoint wait until `release` is called.
  hold(endpoint: FakeEndpoint): void
  release(): void
  /// Waits until `done(view)` holds.
  until(done: (view: View) => boolean): Promise<View>
  /// Waits until the history is fetched and the comparison has ended, one way or another.
  rest(): Promise<View>
}

function atRest(view: View): boolean {
  if (view.pull.kind !== 'pull' || view.pull.history.fetch.state === 'loading') return false
  const shown = view.pull.comparison
  if (view.pull.history.fetch.state !== 'done' || shown === null || shown.kind === 'unnamed') return true
  return shown.result.state !== 'pending' && shown.result.state !== 'loading' && shown.commits.state !== 'loading'
}

interface PageOptions {
  /// The heads the branch pointed at, oldest first. Default: H1, H2, H3.
  readonly heads?: readonly CommitSha[]
  /// The cache of an earlier visit.
  readonly store?: CacheStore
  /// Prepares the fake before the page loads.
  readonly prepare?: (fake: FakeGitHub) => void
  /// Default: the page's own budget.
  readonly maxBlobBytes?: number
  /// What the pull request says otherwise than `fixture` does.
  readonly pull?: Partial<PullRequestFixture>
}

function open(search: string, options: PageOptions = {}): Page {
  const fake = createFakeGitHub(REPO, repo)
  fake.addPullRequest(fixture(options.heads ?? [H1, H2, H3], options.pull))
  options.prepare?.(fake)

  const holding = new Set<FakeEndpoint | 'other'>()
  let held: (() => void)[] = []
  // A held answer is delivered on release whatever became of its request:
  // the worst a network can do to a selection that was left.
  const fetch: FetchLike = async (url, init) => {
    const index = fake.requests.length
    const response = await fake.fetch(url, init)
    if (holding.has(fake.requests[index].endpoint)) await new Promise<void>((resume) => held.push(resume))
    return response
  }

  const timers = createFakeTimers(NOW)
  const settings = createFakeSettings('a-token')
  const navigation = createFakeNavigation(search)
  const github = createGitHub({
    token: settings.token,
    store: options.store ?? createMemoryStore(),
    ids: core,
    fetch,
    now: timers.now,
  })
  const maxBlobBytes = options.maxBlobBytes ?? MAX_BLOB_BYTES
  const compared: CompareInput[] = []
  const readInFull: string[] = []
  const counted: typeof core = {
    ...core,
    compare: (input, ...rest) => (compared.push(input), core.compare(input, ...rest)),
    rowInFull: (input, sources, key) => (readInFull.push(key), core.rowInFull(input, sources, key)),
  }
  const session = createSession({ core: counted, history, github, navigation, settings, timers, maxBlobBytes })

  const until = async (done: (view: View) => boolean) => {
    for (let turn = 0; turn < 3000; turn++) {
      if (done(session.getView())) return session.getView()
      await new Promise((resume) => setTimeout(resume, 0))
    }
    throw new Error(`the page did not get there: ${describeView(session.getView())}`)
  }
  return {
    session,
    navigation,
    timers,
    fake,
    compared,
    readInFull,
    count: (endpoint) => fake.requests.filter((request) => request.endpoint === endpoint).length,
    hold: (endpoint) => void holding.add(endpoint),
    release: () => {
      holding.clear()
      for (const resume of held) resume()
      held = []
    },
    until,
    rest: () => until(atRest),
  }
}

function pullOf(view: View): Extract<PullView, { kind: 'pull' }> {
  if (view.pull.kind !== 'pull') throw new Error(`the view shows ${view.pull.kind}, not a pull request`)
  return view.pull
}

function pairOf(view: View): Extract<ComparisonView, { kind: 'named' }> {
  const shown = pullOf(view).comparison
  if (shown?.kind !== 'named') throw new Error(`the comparison is ${shown?.kind ?? 'absent'}`)
  return shown
}

function readyOf(view: View): Comparison {
  const { result } = pairOf(view)
  if (result.state !== 'ready') throw new Error(`the result is ${describeView(view)}`)
  return result.comparison
}

function describeView(view: View): string {
  if (view.pull.kind !== 'pull') return view.pull.kind
  const shown = view.pull.comparison
  const fetch = JSON.stringify(view.pull.history.fetch)
  if (shown?.kind !== 'named') return `fetch ${fetch}, comparison ${shown?.kind ?? 'absent'}`
  const { result } = shown
  const detail = result.state === 'failed' ? JSON.stringify(result.failure) : ''
  return `fetch ${fetch}, old ${JSON.stringify(shown.old)}, new ${shown.new.state}, result ${result.state} ${detail}`
}

function link(heads: { commit?: string; base?: string } = {}): string {
  const commit = heads.commit === undefined ? '' : `&commit=${heads.commit}`
  const old = heads.base === undefined ? '' : `&base=${heads.base}`
  return `?pull=${pullRequestUrl(PR)}${commit}${old}`
}

/// Each row as "status path", then its changed lines, or their number when there are many.
function rowsOf(comparison: Comparison): string[] {
  return comparison.rows.flatMap((row) => {
    const changed = 'delta' in row && row.delta.kind === 'lines' ? changedLines(row.delta) : []
    const shown = changed.length > 20 ? [`${changed.length} lines`] : changed.map((line) => line.trimEnd())
    return [`${row.status} ${row.path}`, ...shown.map((line) => `  ${line}`)]
  })
}

describe('loading a URL', () => {
  it('shows that comparison, within the request budget, and the header adds up', async () => {
    const page = open(link({ commit: H3, base: H1 }))
    const comparison = readyOf(await page.rest())

    expect(comparison.commits).toEqual({ b1: M0, h1: H1, b2: M1, h2: H3 })
    expect(pairOf(page.session.getView()).four).toEqual(comparison.commits)
    expect(rowsOf(comparison)).toEqual([
      `changed ${DEEP}`,
      '  -h1:20 line 20',
      '  +h2:20 author 20',
      'changed fresh/big.txt',
      '  60000 lines',
      'identical src/app.txt',
    ])
    expect(badAccounting(comparison)).toEqual([])
    expect(badLineRefs(repo, comparison)).toEqual([])
    const { rows, counts } = comparison.summary
    expect([rows, counts]).toEqual([3, { identical: 1, changed: 2, conflict: 0, 'not-compared': 0 }])

    expect({
      history: page.count('pull-request') + page.count('refs') + page.count('activity'),
      compare: page.count('compare'),
      trees: page.count('trees'),
      blobs: page.count('blobs'),
      raw: page.count('blob-raw'),
    }).toEqual({ history: 2, compare: 2, trees: 4, blobs: 1, raw: 1 })
    expect(page.navigation.writes).toEqual([])
  })

  it("the page drawn from it prints the four commits, the counts and the new version's new line, and nothing of the target branch's change", async () => {
    const page = open(link({ commit: H2, base: H1 }))
    const comparison = readyOf(await page.rest())
    const markup = renderToStaticMarkup(createElement(App, { session: page.session }))

    for (const sha of [M0, H1, M1, H2]) expect(markup).toContain(shortSha(sha))
    const counts = statusCounts(comparison.summary)
    expect(counts.map((part) => part.status)).toEqual(['changed', 'identical'])
    for (const part of counts) expect(markup).toContain(`${part.text}<`)
    expect(markup).toContain(DEEP)
    expect(markup).toContain('author 20')
    // docs/guide.txt changed only upstream, and src/app.txt is identical: neither is drawn.
    expect(markup).not.toContain('upstream 3')
    expect(markup).not.toContain('author 10')
  })
})

describe('the address bar', () => {
  it('a second visit to the same URL costs the two history requests and shows the same rows', async () => {
    const store = createMemoryStore()
    const first = open(link({ commit: H3, base: H1 }), { store })
    const before = rowsOf(readyOf(await first.rest()))

    const second = open(link({ commit: H3, base: H1 }), { store })
    expect(rowsOf(readyOf(await second.rest()))).toEqual(before)
    expect(second.fake.requests.map((request) => request.endpoint).sort()).toEqual(['activity', 'pull-request'])
  })

  it('a link without heads shows the last two pushes and names them with one replaceState', async () => {
    const page = open(link())
    const comparison = readyOf(await page.rest())
    expect(comparison.commits).toEqual({ b1: M1, h1: H2, b2: M1, h2: H3 })
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: link({ commit: H3, base: H2 }) }])
  })

  it('Back from a filled-in default leaves the app; Back after a choice returns to the choice before it', async () => {
    const page = open(link())
    await page.rest()
    expect(page.navigation.entries).toHaveLength(1)

    page.session.selectRow(1)
    expect(readyOf(await page.rest()).commits).toEqual({ b1: M0, h1: H1, b2: M1, h2: H2 })
    page.session.selectOld('none')
    expect(readyOf(await page.rest()).commits).toEqual({ b1: M1, h1: M1, b2: M1, h2: H2 })
    expect(page.navigation.entries).toEqual([
      link({ commit: H3, base: H2 }),
      link({ commit: H2, base: H1 }),
      link({ commit: H2, base: 'none' }),
    ])

    expect(page.navigation.back()).toBe(true)
    expect(readyOf(await page.rest()).commits).toEqual({ b1: M0, h1: H1, b2: M1, h2: H2 })
    expect(page.navigation.back()).toBe(true)
    expect(readyOf(await page.rest()).commits).toEqual({ b1: M1, h1: H2, b2: M1, h2: H3 })
    expect(page.navigation.back()).toBe(false)
    expect(page.navigation.writes.map((write) => write.how)).toEqual(['replace', 'push', 'push'])
  })

  it('an answer that arrives for a selection the reviewer left never shows under the current one', async () => {
    const page = open(link({ commit: H3, base: H1 }))
    page.hold('blobs')
    await page.until((view) => {
      const result = pullOf(view).comparison?.kind === 'named' ? pairOf(view).result : null
      return result?.state === 'loading' && result.partial !== null && page.count('blobs') === 1
    })

    page.session.selectRow(1)
    await page.until((view) => pairOf(view).key === `${H2}:${H1}` && pairOf(view).result.state === 'loading')
    page.release()
    const comparison = readyOf(await page.rest())
    expect(comparison.commits).toEqual({ b1: M0, h1: H1, b2: M1, h2: H2 })
    expect(rowsOf(comparison)).toEqual([`changed ${DEEP}`, '  -h1:20 line 20', '  +h2:20 author 20', 'identical src/app.txt'])
    expect(badLineRefs(repo, comparison)).toEqual([])

    // Let anything still under way for the first pair land, then look again.
    const settled = page.session.getView()
    for (let turn = 0; turn < 50; turn++) await new Promise((resume) => setTimeout(resume, 0))
    expect(page.session.getView()).toBe(settled)
  })
})

describe('one path for every pair', () => {
  it('an old link whose base is the target tip gives the plain diff of the new head, marked as outside the push history', async () => {
    const page = open(link({ commit: H2, base: M1 }))
    const view = await page.rest()
    const pair = pairOf(view)
    const comparison = readyOf(view)

    expect(comparison.commits).toEqual({ b1: M1, h1: M1, b2: M1, h2: H2 })
    expect(pair.selection).toEqual({ new: { sha: H2, row: 1 }, old: { sha: M1, row: null } })
    expect(pair.oldChoices.at(-1)).toEqual({ sha: M1, row: null })
    expect(pullOf(view).history.shown?.rows.some((row) => row.isOld)).toBe(false)
    expect(rowsOf(comparison)).toEqual([
      `changed ${DEEP}`,
      '  -h1:5 line 5',
      '  +h2:5 author 5',
      '  -h1:20 line 20',
      '  +h2:20 author 20',
      'changed src/app.txt',
      '  -h1:10 line 10',
      '  +h2:10 author 10',
    ])
    expect(badLineRefs(repo, comparison)).toEqual([])
    // The same requests as any other pair: two ranges, the trees, one blob batch.
    expect(page.count('compare')).toBe(2)
    expect(page.count('blobs')).toBe(1)
    expect(page.navigation.writes).toEqual([])
  })

  it('old = none compares the empty version at the new base, and every commit is new', async () => {
    const page = open(link({ commit: H2, base: 'none' }))
    const view = await page.rest()
    const pair = pairOf(view)
    expect(pair.old).toEqual({ state: 'empty', at: M1 })
    expect(readyOf(view).commits).toEqual({ b1: M1, h1: M1, b2: M1, h2: H2 })
    expect(rowsOf(readyOf(view)).filter((line) => !line.startsWith(' '))).toEqual([`changed ${DEEP}`, 'changed src/app.txt'])
    expect(pair.commits.state === 'ready' && pair.commits.pairs.map((entry) => entry.kind)).toEqual(['added'])
    expect(page.count('compare')).toBe(1)
  })

  it('a branch pushed once has one row and compares it with nothing before it', async () => {
    const page = open(link(), { heads: [H1] })
    const view = await page.rest()
    expect(pullOf(view).history.shown?.rows.map((row) => [row.row.sha, row.isNew, row.isOld])).toEqual([[H1, true, false]])
    expect(pairOf(view).selection.old).toBe('none')
    expect(pairOf(view).oldChoices).toEqual([])
    expect(readyOf(view).commits).toEqual({ b1: M0, h1: M0, b2: M0, h2: H1 })
    expect(page.navigation.writes).toEqual([{ how: 'replace', search: link({ commit: H1, base: 'none' }) }])
  })

  it('a pair that changed nothing says so only from a finished comparison', async () => {
    const page = open(link({ commit: H2, base: H2 }))
    const comparison = readyOf(await page.rest())
    expect(comparison.summary.verdict).toBe('equal')
    expect(comparison.summary.counts.identical).toBe(comparison.summary.rows)
  })
})

// ---------------------------------------------------------------------------
// A branch of several commits, rebased
//
//   M0 --- M1                    main
//    \      \-- R1 -- R2 -- R3    second push: S1 rebased as it was, S2 with one more edit, one new commit
//     \-- S1 -- S2               first push

const date = (day: number) => ({ authorName: 'Ada', authorEmail: 'ada@example.test', authorDate: `2026-01-0${day}T00:00:00Z` })
const appEdit = { 'src/app.txt': edit(lines(30), { 10: 'author 10\n' }) }
const S1 = repo.add({ ...base, ...appEdit }, { parents: [M0], message: 'edit the app', ...date(3) })
const S2 = repo.add({ ...base, ...appEdit, [DEEP]: feature[DEEP] }, { parents: [S1], message: 'edit deep', ...date(4) })
const R1 = repo.add({ ...upstream, ...appEdit }, { parents: [M1], message: 'edit the app', ...date(3) })
const R2 = repo.add({ ...upstream, ...appEdit, [DEEP]: reworked[DEEP] }, { parents: [R1], message: 'edit deep', ...date(4) })
const kept = { 'src/keep.txt': edit(lines(10), { 2: 'kept 2\n' }) }
const R3 = repo.add({ ...upstream, ...appEdit, [DEEP]: reworked[DEEP], ...kept }, { parents: [R2], message: 'keep', ...date(5) })

/// At rest, with the commit list ready and no check still running.
function checked(view: View): boolean {
  const shown = view.pull.kind === 'pull' ? view.pull.comparison : null
  if (!atRest(view) || shown?.kind !== 'named' || shown.commits.state !== 'ready') return false
  return shown.commits.checks.every((check) => check.state !== 'loading')
}

describe('one commit of the list', () => {
  const stack = { heads: [S2, R3] }
  const pair = link({ commit: R3, base: S2 })

  it('a link with only and onlyold shows those two commits compared alone, and the list says which commits changed', async () => {
    const page = open(`${pair}&only=${R2}&onlyold=${S2}`, stack)
    const view = await page.until(checked)
    const shown = pairOf(view)
    const comparison = readyOf(view)

    expect(shown.focus).toMatchObject({ state: 'ready', new: { sha: R2, parents: [R1] }, old: { sha: S2, parents: [S1] } })
    expect(comparison.commits).toEqual({ b1: S1, h1: S2, b2: R1, h2: R2 })
    expect(shown.four).toEqual(comparison.commits)
    expect(rowsOf(comparison)).toEqual([`changed ${DEEP}`, '  -h1:20 line 20', '  +h2:20 author 20'])
    expect(badAccounting(comparison)).toEqual([])
    expect(badLineRefs(repo, comparison)).toEqual([])

    // The header and the list are those of the whole pushes.
    expect(shown.key).toBe(`${R3}:${S2}`)
    expect(shown.old).toMatchObject({ state: 'based', version: { base: M0, head: S2 }, ownCommits: 2 })
    expect(shown.new).toMatchObject({ state: 'based', version: { base: M1, head: R3 }, ownCommits: 3 })
    if (shown.commits.state !== 'ready') throw new Error(`the commit list is ${shown.commits.state}`)
    expect(shown.commits.pairs.map((line) => [line.kind, 'new' in line ? line.new.sha : null])).toEqual([
      ['paired', R1],
      ['paired', R2],
      ['added', R3],
    ])
    const [first, second, third] = shown.commits.checks
    expect(first).toMatchObject({ state: 'ready', summary: { verdict: 'equal', added: 0, removed: 0 } })
    expect(second).toEqual({ state: 'ready', summary: comparison.summary })
    expect(comparison.summary).toMatchObject({ verdict: 'differs', added: 1, removed: 1 })
    expect(third).toEqual({ state: 'none' })
    expect(page.navigation.writes).toEqual([])
  })

  it('clicking a line compares it alone, an added one against its parent, and Back returns line by line to the whole pushes', async () => {
    const page = open(pair, stack)
    const whole = readyOf(await page.rest())
    expect(whole.commits).toEqual({ b1: M0, h1: S2, b2: M1, h2: R3 })
    expect(rowsOf(whole).filter((line) => !line.startsWith(' '))).toEqual([`changed ${DEEP}`, 'identical src/app.txt', 'changed src/keep.txt'])

    page.session.selectCommit(0)
    const rebased = readyOf(await page.rest())
    expect(rebased.commits).toEqual({ b1: M0, h1: S1, b2: M1, h2: R1 })
    expect(rowsOf(rebased)).toEqual(['identical src/app.txt'])
    expect(rebased.summary.verdict).toBe('equal')

    page.session.selectCommit(2)
    const added = readyOf(await page.rest())
    expect(added.commits).toEqual({ b1: R2, h1: R2, b2: R2, h2: R3 })
    expect(rowsOf(added)).toEqual(['changed src/keep.txt', '  -h1:2 line 2', '  +h2:2 kept 2'])
    expect(badLineRefs(repo, added)).toEqual([])
    expect(pairOf(page.session.getView()).focus).toMatchObject({ state: 'ready', new: { sha: R3 }, old: null })
    expect(page.navigation.entries).toEqual([pair, `${pair}&only=${R1}&onlyold=${S1}`, `${pair}&only=${R3}`])

    expect(page.navigation.back()).toBe(true)
    expect(readyOf(await page.rest()).commits).toEqual(rebased.commits)
    expect(page.navigation.back()).toBe(true)
    const again = await page.rest()
    expect(pairOf(again).focus).toBeNull()
    expect(readyOf(again)).toBe(whole)
    expect(page.navigation.back()).toBe(false)
    expect(page.navigation.writes.map((write) => write.how)).toEqual(['push', 'push'])
  })

  it('a commit of the new push is compared alone also when GitHub no longer serves the old head: its own change needs nothing of it', async () => {
    const page = open(`${pair}&only=${R2}`, { ...stack, prepare: (fake) => fake.collect(S2) })
    const view = await page.rest()
    const shown = pairOf(view)
    expect(shown.old).toEqual({ state: 'unavailable' })
    expect(shown.focus).toMatchObject({ state: 'ready', new: { sha: R2 }, old: null })
    const comparison = readyOf(view)
    expect(comparison.commits).toEqual({ b1: R1, h1: R1, b2: R1, h2: R2 })
    expect(shown.four).toEqual(comparison.commits)
    // R2's own change: both of its lines, as against its parent.
    expect(rowsOf(comparison)).toEqual([`changed ${DEEP}`, '  -h1:5 line 5', '  +h2:5 author 5', '  -h1:20 line 20', '  +h2:20 author 20'])
    expect(badLineRefs(repo, comparison)).toEqual([])
    expect(renderToStaticMarkup(createElement(App, { session: page.session }))).toContain('author 20')
  })

  it('a commit the address names that the version does not have is not compared with anything, and the list is still checked', async () => {
    const page = open(`${pair}&only=${S1}`, stack)
    const view = await page.until(checked)
    expect(pairOf(view)).toMatchObject({
      focus: { state: 'unusable', param: 'only', text: S1, why: 'not-in-version' },
      result: { state: 'blocked' },
      four: null,
      commits: { state: 'ready', checks: [{ state: 'ready' }, { state: 'ready' }, { state: 'none' }] },
    })
  })
})

// ---------------------------------------------------------------------------
// The page of one commit: the whole App drawn from the session
//
//   M0 --- M1                    main; M1 rewrites line 3 of the guide
//    \      \-- U1 -- U2 -- U3    second push: U2 settles T2's line against M1's, U3 is T3 reworded
//     \-- T1 -- T2 -- T3         first push; T2 rewrites line 3 of the guide too

const guideEdit = { 'docs/guide.txt': edit(lines(20), { 3: 'author 3\n' }) }
const guideSettled = { 'docs/guide.txt': edit(lines(20), { 3: 'author 3, upstream 3\n' }) }
const deepEdit = { [DEEP]: feature[DEEP] }
const WHY = 'edit deep\n\nThe fifth line was wrong.\nIt is right now.'
const WHY_REWORDED = 'edit deep\n\nThe fifth line was wrong.\nIt is right in every case now.\nSee the guide.'
const T1 = repo.add({ ...base, ...appEdit }, { parents: [M0], message: 'edit the app', ...date(6) })
const T2 = repo.add({ ...base, ...appEdit, ...guideEdit }, { parents: [T1], message: 'edit the guide', ...date(7) })
const T3 = repo.add({ ...base, ...appEdit, ...guideEdit, ...deepEdit }, { parents: [T2], message: WHY, ...date(8) })
const U1 = repo.add({ ...upstream, ...appEdit }, { parents: [M1], message: 'edit the app', ...date(6) })
const U2 = repo.add({ ...upstream, ...appEdit, ...guideSettled }, { parents: [U1], message: 'edit the guide', ...date(7) })
const U3 = repo.add({ ...upstream, ...appEdit, ...guideSettled, ...deepEdit }, { parents: [U2], message: WHY_REWORDED, ...date(8) })

function draw(page: Page): string {
  return renderToStaticMarkup(createElement(App, { session: page.session }))
}

/// The note of each line of the commit list, as the page prints it.
function notesOf(markup: string): string[] {
  return [...markup.matchAll(/<td class="commit-note"[^>]*>(.*?)<\/td>/g)].map((match) => match[1].replace(/<[^>]*>/g, ''))
}

/// The lines of every open message diff on the page, each as its sign and its text.
function messageLinesOf(markup: string): string[] {
  const lines = markup.matchAll(/<div class="message-line [a-z-]+"><span class="line-sign">(.)<\/span><span class="line-code">([^<]*)<\/span><\/div>/g)
  return [...lines].map(([, sign, text]) => `${sign}${text}`)
}

function linesOf(view: View) {
  const { commits } = pairOf(view)
  if (commits.state !== 'ready') throw new Error(`the commit list is ${commits.state}`)
  return commits
}

describe('the page of one commit', () => {
  const stack = { heads: [S2, R3] }
  const pair = link({ commit: R3, base: S2 })

  it('a link with only and onlyold draws that comparison, says which two commits it is of, and marks their line', async () => {
    const page = open(`${pair}&only=${R2}&onlyold=${S2}`, stack)
    const { focus } = pairOf(await page.until(checked))
    if (focus?.state !== 'ready') throw new Error(`the focus is ${focus?.state ?? 'absent'}`)
    const markup = draw(page)

    expect(markup).toContain(escaped(focusTitle(focus, 'interdiff')))
    expect(focusTitle(focus, 'interdiff')).toContain(shortSha(R2))
    expect(focusTitle(focus, 'interdiff')).toContain(shortSha(S2))
    expect(markup).toContain(escaped(focusMethod('interdiff')))
    const [, marked, ...others] = markup.slice(markup.indexOf('class="commit-list"')).split('aria-current="true"')
    expect(others).toEqual([])
    expect(marked.slice(0, marked.indexOf('</tr>'))).toContain(`>${shortSha(R2)}<`)
    // R2's own change against S2's, and not the commit the whole versions differ by as well.
    expect(markup).toContain('author 20')
    expect(markup).not.toContain('kept 2')
    expect(markup).not.toContain('src/keep.txt')
    expect(notesOf(markup)).toEqual(['unchanged', 'changed +1 -1', 'added'])
  })

  it('pressing a line draws that commit alone, and Back draws the page as it was before', async () => {
    const page = open(pair, stack)
    await page.until(checked)
    const before = draw(page)
    expect(before).not.toContain('data-focus=')
    expect(before).toContain('kept 2')

    page.session.selectCommit(2)
    await page.until(checked)
    const alone = draw(page)
    const { focus } = pairOf(page.session.getView())
    if (focus?.state !== 'ready') throw new Error(`the focus is ${focus?.state ?? 'absent'}`)
    expect(alone).toContain('data-focus="ready"')
    expect(focusTitle(focus, 'new')).toContain(shortSha(R3))
    expect(alone).toContain(escaped(focusTitle(focus, 'new')))
    expect(alone).toContain(escaped(focusMethod('new')))
    expect(alone).toContain('kept 2')
    expect(alone).not.toContain('author 20')

    expect(page.navigation.back()).toBe(true)
    await page.until(checked)
    expect(draw(page)).toBe(before)
  })

  it('a commit rebased over a conflict says so on its line, and a reworded one prints how its message changed', async () => {
    const page = open(link({ commit: U3, base: T3 }), { heads: [T3, U3] })
    const view = await page.until(checked)
    const { pairs, checks } = linesOf(view)
    const markup = draw(page)

    expect(pairs.map((line) => [line.kind, 'new' in line ? line.new.sha : null])).toEqual([
      ['paired', U1],
      ['paired', U2],
      ['paired', U3],
    ])
    expect(checks.map(checkFound)).toEqual(['unchanged', 'conflict', 'unchanged'])
    expect(notesOf(markup)).toEqual(pairs.map((line, index) => escaped(pairingText(line, checks[index]))))
    expect(notesOf(markup)).toEqual(['unchanged', 'conflict +1 -1', 'unchanged, reworded'])
    expect(occurrences(markup, 'data-found="conflict"')).toBe(1)

    expect(markup).not.toContain('<tr class="commit-message">')

    page.session.selectCommit(2)
    expect(messageLinesOf(draw(page))).toEqual([
      ' The fifth line was wrong.',
      '-It is right now.',
      '+It is right in every case now.',
      '+See the guide.',
    ])
    page.session.selectCommit(1)
    const conflict = readyOf(await page.rest())
    expect(conflict.commits).toEqual({ b1: T1, h1: T2, b2: U1, h2: U2 })
    expect(conflict.summary).toEqual(checks[1].state === 'ready' ? checks[1].summary : null)
    expect(conflict.summary.counts).toEqual({ identical: 0, changed: 0, conflict: 1, 'not-compared': 0 })
    expect(badLineRefs(repo, conflict)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// The three views of one pair
//
//   M0 --- M1                    main
//    \      \-- R1 -- R2 -- R3    second push, as above
//     \-- S1 -- P2 -- P3         first push: P2 is not in the second, P3 is S2 on top of it
//
// The commit list: S1 with R1, P3 with R2, R3 added, P2 dropped.

const guideLine = { 'docs/guide.txt': edit(lines(20), { 8: 'dropped 8\n' }) }
const P2 = repo.add({ ...base, ...appEdit, ...guideLine }, { parents: [S1], message: 'edit the guide', ...date(1) })
const P3 = repo.add({ ...base, ...appEdit, ...guideLine, [DEEP]: feature[DEEP] }, { parents: [P2], message: 'edit deep', ...date(4) })

/// What is wrong with `comparison` as the own diff of the version
/// `base`..`head`, by the repository: its commits are the empty version at
/// the base and the version, it draws exactly the files whose entry the
/// version changes, and each file's hunks turn the base's text into the head's.
function badOwnDiff(comparison: Comparison, version: { readonly base: CommitSha; readonly head: CommitSha }): string[] {
  const { base: from, head } = version
  const found: string[] = []
  if (JSON.stringify(comparison.commits) !== JSON.stringify({ b1: from, h1: from, b2: from, h2: head })) {
    found.push(`the commits are ${JSON.stringify(comparison.commits)}`)
  }
  const oidAt = (commit: CommitSha, path: string) => repo.entryAt(commit, path)?.oid ?? null
  const differing = Object.keys(base).filter((path) => oidAt(from, path) !== oidAt(head, path))
  const drawn = comparison.rows.flatMap((row) => (row.status === 'changed' ? [row] : []))
  if (drawn.length !== comparison.rows.length) found.push('a row of an own diff is not a changed file')
  if (drawn.map((row) => row.path).sort().join() !== differing.sort().join()) {
    found.push(`the files drawn are ${drawn.map((row) => row.path).join()}, the files changed ${differing.join()}`)
  }
  for (const row of drawn) {
    if (applyDelta(repo.textAt(from, row.path) ?? '', row.delta) !== repo.textAt(head, row.path)) {
      found.push(`the hunks of ${row.path} do not turn the base's text into the head's`)
    }
  }
  return [...found, ...badLineRefs(repo, comparison), ...badAccounting(comparison)]
}

describe('the three views', () => {
  const stack = { heads: [P3, R3] }
  const pair = link({ commit: R3, base: P3 })
  const [oldVersion, newVersion] = [{ base: M0, head: P3 }, { base: M1, head: R3 }]

  it('show the interdiff, the new push and the old push, each side as the repository has it; Back and Forward return to each without a request', async () => {
    const page = open(pair, stack)
    const interdiff = readyOf(await page.until(checked))
    expect(interdiff.commits).toEqual({ b1: M0, h1: P3, b2: M1, h2: R3 })
    expect(pairOf(page.session.getView()).view).toEqual({ shown: 'interdiff', available: ['interdiff', 'new', 'old'] })

    page.session.selectView('new')
    const ofNew = readyOf(await page.until(checked))
    expect(badOwnDiff(ofNew, newVersion)).toEqual([])
    expect(rowsOf(ofNew)).toEqual([
      `changed ${DEEP}`,
      '  -h1:5 line 5',
      '  +h2:5 author 5',
      '  -h1:20 line 20',
      '  +h2:20 author 20',
      'changed src/app.txt',
      '  -h1:10 line 10',
      '  +h2:10 author 10',
      'changed src/keep.txt',
      '  -h1:2 line 2',
      '  +h2:2 kept 2',
    ])
    const drawnNew = draw(page)
    expect(drawnNew).toContain('kept 2')
    expect(drawnNew).not.toContain('dropped 8')

    page.session.selectView('old')
    const ofOld = readyOf(await page.until(checked))
    expect(badOwnDiff(ofOld, oldVersion)).toEqual([])
    expect(rowsOf(ofOld).filter((line) => !line.startsWith(' '))).toEqual([`changed ${DEEP}`, 'changed docs/guide.txt', 'changed src/app.txt'])
    const drawnOld = draw(page)
    expect(drawnOld).toContain('dropped 8')
    expect(drawnOld).not.toContain('kept 2')
    expect(drawnOld).not.toContain('author 20')
    expect(page.navigation.entries).toEqual([pair, `${pair}&view=new`, `${pair}&view=old`])

    // The header and the commit list are those of the pair under every view.
    const shown = pairOf(page.session.getView())
    expect(shown).toMatchObject({ old: { version: oldVersion }, new: { version: newVersion }, four: ofOld.commits })
    expect(linesOf(page.session.getView()).pairs.map((line) => line.kind)).toEqual(['paired', 'paired', 'added', 'dropped'])

    const requests = page.fake.requests.length
    for (const [move, comparison] of [['back', ofNew], ['back', interdiff], ['forward', ofNew], ['forward', ofOld]] as const) {
      expect(page.navigation[move]()).toBe(true)
      expect(readyOf(await page.rest())).toBe(comparison)
    }
    expect(draw(page)).toBe(drawnOld)
    expect(page.fake.requests).toHaveLength(requests)
    expect(page.navigation.writes.map((write) => write.how)).toEqual(['push', 'push'])
  })

  it('show one commit the same three ways: against its counterpart, and each of the two on its own parent', async () => {
    const focus = `${pair}&only=${R2}&onlyold=${P3}`
    const cases = [
      ['', { b1: P2, h1: P3, b2: R1, h2: R2 }, [`changed ${DEEP}`, '  -h1:20 line 20', '  +h2:20 author 20']],
      ['&view=new', { base: R1, head: R2 }, [`changed ${DEEP}`, '  -h1:5 line 5', '  +h2:5 author 5', '  -h1:20 line 20', '  +h2:20 author 20']],
      ['&view=old', { base: P2, head: P3 }, [`changed ${DEEP}`, '  -h1:5 line 5', '  +h2:5 author 5']],
    ] as const
    for (const [view, commits, rows] of cases) {
      const page = open(focus + view, stack)
      const comparison = readyOf(await page.until(checked))
      if ('base' in commits) expect(badOwnDiff(comparison, commits), view).toEqual([])
      else expect(comparison.commits, view).toEqual(commits)
      expect(rowsOf(comparison), view).toEqual(rows)
      expect(pairOf(page.session.getView()).four, view).toEqual(comparison.commits)
      expect(pairOf(page.session.getView()).focus, view).toMatchObject({ state: 'ready', new: { sha: R2 }, old: { sha: P3 } })
      expect(page.navigation.writes, view).toEqual([])
    }
  })

  it('pressing a dropped line shows that commit of the old push alone, on its parent, and Back returns to the pushes', async () => {
    const page = open(pair, stack)
    const whole = readyOf(await page.until(checked))
    page.session.selectCommit(3)
    const view = await page.until(checked)
    const shown = pairOf(view)
    expect(shown.focus).toMatchObject({ state: 'ready', new: null, old: { sha: P2, parents: [S1] } })
    expect(shown.view).toEqual({ shown: 'old', available: ['old'] })
    expect(badOwnDiff(readyOf(view), { base: S1, head: P2 })).toEqual([])
    expect(rowsOf(readyOf(view))).toEqual(['changed docs/guide.txt', '  -h1:8 line 8', '  +h2:8 dropped 8'])
    expect(page.navigation.entries).toEqual([pair, `${pair}&onlyold=${P2}`])
    const markup = draw(page)
    expect(markup).toContain('dropped 8')
    expect(markup).not.toContain('author 5')

    expect(page.navigation.back()).toBe(true)
    const again = await page.rest()
    expect(pairOf(again).focus).toBeNull()
    expect(readyOf(again)).toBe(whole)
  })

  it('offer the views whose sides the address names, whatever view it asks for, and compare the first of them in its place', async () => {
    const all = ['interdiff', 'new', 'old'] as const
    const whole = { interdiff: [M0, P3, M1, R3], new: [M1, M1, M1, R3], old: [M0, M0, M0, P3] }
    const commit = { interdiff: [P2, P3, R1, R2], new: [R1, R1, R1, R2], old: [P2, P2, P2, P3] }
    const cases: [query: string, available: readonly (typeof all)[number][], fours: Readonly<Record<string, readonly CommitSha[]>>][] = [
      [`&base=${P3}`, all, whole],
      ['&base=none', ['new'], whole],
      [`&base=${P3}&only=${R2}`, ['new'], commit],
      [`&base=${P3}&onlyold=${P3}`, ['old'], commit],
      [`&base=${P3}&only=${R2}&onlyold=${P3}`, all, commit],
      ['&base=none&only=' + R2, ['new'], commit],
      // The empty old version has no commit to look at alone.
      [`&base=none&onlyold=${P3}`, [], commit],
      [`&base=none&only=${R2}&onlyold=${P3}`, [], commit],
    ]
    for (const [query, available, fours] of cases) {
      for (const asked of all) {
        const search = `${link({ commit: R3 })}${query}${asked === 'interdiff' ? '' : `&view=${asked}`}`
        const page = open(search, stack)
        const shown = pairOf(await page.rest())
        const view = available.includes(asked) ? asked : (available[0] ?? asked)
        expect(shown.view, search).toEqual({ shown: view, available })
        if (available.length === 0) {
          expect(shown, search).toMatchObject({ focus: { state: 'unusable', param: 'onlyold' }, result: { state: 'blocked' }, four: null })
        } else {
          const [b1, h1, b2, h2] = fours[view]
          expect(readyOf(page.session.getView()).commits, search).toEqual({ b1, h1, b2, h2 })
        }
        expect(page.navigation.writes, search).toEqual([])
      }
    }
  })

  it('ask GitHub for nothing of the side a view does not show: no metadata of its commit, no tree at it', async () => {
    // No commit of the two pushes pairs, so no check asks for anything either.
    const unpaired = { heads: [P3, H2] }
    const address = `${link({ commit: H2, base: P3 })}&only=${H2}&onlyold=${P3}`
    const asked = async (search: string) => {
      const page = open(search, unpaired)
      const view = await page.until(checked)
      expect(linesOf(view).checks.map((check) => check.state), search).toEqual(['none', 'none', 'none', 'none'])
      const named = (commit: CommitSha) =>
        page.fake.requests.some((request) => request.endpoint === 'trees' && (request.body ?? '').includes(`${commit}:`))
      return {
        four: Object.values(readyOf(view).commits),
        oldCommit: page.fake.requests.some((request) => request.url.includes(`/compare/${P2}...${P3}`)),
        treesOfOld: [M0, P2, P3].some(named),
        treesOfNew: [M1, H2].some(named),
      }
    }
    expect(await asked(address)).toEqual({ four: [P2, P3, M1, H2], oldCommit: true, treesOfOld: true, treesOfNew: true })
    expect(await asked(`${address}&view=new`)).toEqual({ four: [M1, M1, M1, H2], oldCommit: false, treesOfOld: false, treesOfNew: true })
    expect(await asked(`${address}&view=old`)).toEqual({ four: [P2, P2, P2, P3], oldCommit: true, treesOfOld: true, treesOfNew: false })
    const pushes = link({ commit: H2, base: P3 })
    expect(await asked(`${pushes}&view=new`)).toMatchObject({ four: [M1, M1, M1, H2], treesOfOld: false, treesOfNew: true })
    expect(await asked(`${pushes}&view=old`)).toMatchObject({ four: [M0, M0, M0, P3], treesOfOld: true, treesOfNew: false })
  })
})

// ---------------------------------------------------------------------------
// The switch as the page draws it, pressed as a reader presses it

interface Choice {
  readonly text: string
  readonly pressed: boolean
  readonly disabled: boolean
}

/// The buttons of the view switch in a drawn page, in order.
function switchOf(markup: string): Choice[] {
  const buttons = markup.matchAll(/<button type="button" class="view-choice" aria-pressed="(true|false)"( disabled="")? title="[^"]*">([^<]*)<\/button>/g)
  return [...buttons].map(([, pressed, disabled, text]) => ({ text, pressed: pressed === 'true', disabled: disabled !== undefined }))
}

/// The whole switch: all three buttons in their order, `shown` pressed and exactly `available` enabled.
function switchWith(shown: ViewName, available: readonly ViewName[]): Choice[] {
  return (['interdiff', 'new', 'old'] as const).map((text) => ({ text, pressed: text === shown, disabled: !available.includes(text) }))
}

/// The props the App hands the comparison section in a draw of `page`.
function sectionProps(page: Page): ComparisonSectionProps {
  handed.section = null
  draw(page)
  const section = handed.section as ReactElement<ComparisonSectionProps> | null
  if (section === null) throw new Error('the page draws no comparison')
  return section.props
}

/// What the comparison section draws for the props the App hands it in a
/// draw of `page`, with no file switched to another view.
function sectionOf(page: Page): ReactNode {
  return treeOf(ComparisonSectionBody, { ...sectionProps(page), stored: null, setStored: () => {} })
}

/// A press on a button of the switch. A disabled button takes no press.
function pressView(page: Page, view: ViewName): void {
  const [group] = elementsOf(sectionOf(page)).filter((element) => (element.type as { name?: string }).name === 'ViewSwitch')
  const buttons = elementsOf(treeOf(group.type, group.props)).filter((element) => element.type === 'button')
  const button = buttons.find((candidate) => candidate.props.children === view)
  if (button === undefined || (button.props as { disabled?: boolean }).disabled) throw new Error(`"${view}" cannot be pressed`)
  button.props.onClick?.({})
}

/// A press on the subject of a line of the commit list: a click inside the line's row.
function pressLine(page: Page, index: number): void {
  const [list] = elementsOf(sectionOf(page)).filter((element) => element.type === CommitList)
  const drawn = elementsOf(treeOf(list.type, list.props))
  const attribute = (element: (typeof drawn)[number]) => (element.props as { 'data-commit'?: number })['data-commit']
  if (!drawn.some((element) => element.type === 'tr' && attribute(element) === index)) throw new Error(`no line ${index} to press`)
  const row = { getAttribute: (name: string) => (name === 'data-commit' ? String(index) : null) }
  const [body] = drawn.filter((element) => element.type === 'tbody')
  body.props.onClick?.({ target: { closest: (selector: string) => (selector === 'tr[data-commit]' ? row : null) } })
}

/// The diffs a drawn page shows: each file's path, then its changed lines
/// as the sign, the line's number in its own column and the text.
function drawnLines(markup: string): string[] {
  return markup.split('<article class="file-row"').slice(1).flatMap((file) => {
    const path = /<span class="file-path">([^<]*)<\/span>/.exec(file)?.[1] ?? ''
    const changed = file.matchAll(
      /<div class="hunk-line line-(?:added|removed)"><span class="line-num">(\d*)<\/span><span class="line-num">(\d*)<\/span><span class="line-sign">(.)<\/span><span class="line-code">([^<]*)<\/span>/g,
    )
    return [path, ...[...changed].map(([, left, right, sign, text]) => `${sign}${left}${right} ${text}`)]
  })
}

/// The own diff of a version by the repository alone, in the form of
/// `drawnLines`. The fixtures rewrite lines in place, so a rewritten line
/// has one number on both sides.
function ownLines(version: { readonly base: CommitSha; readonly head: CommitSha }): string[] {
  return Object.keys(base).sort().flatMap((path) => {
    const [before, after] = [version.base, version.head].map((commit) => (repo.textAt(commit, path) ?? '').split('\n'))
    const changed = before.flatMap((text, index) => (text === after[index] ? [] : [`-${index + 1} ${text}`, `+${index + 1} ${after[index]}`]))
    return changed.length === 0 ? [] : [path, ...changed]
  })
}

/// The names the column heads give the two commits of an own diff drawn for `side`.
function headsOf(side: 'new' | 'old', base: 'base' | 'parent', version: { readonly base: CommitSha; readonly head: CommitSha }): string[] {
  return [`>${side} ${base} ${shortSha(version.base)}</a>`, `>${side} ${shortSha(version.head)}</a>`]
}

describe('the switch on the page', () => {
  const stack = { heads: [P3, R3] }
  const pair = link({ commit: R3, base: P3 })
  const versions = { new: { base: M1, head: R3 }, old: { base: M0, head: P3 } }
  const ALL = ['interdiff', 'new', 'old'] as const
  /// The part of a drawn page under the files' title line: its note and the
  /// files, without the switch of each file, which names every view.
  const files = (markup: string) =>
    markup
      .slice(markup.indexOf('</div>', markup.indexOf('class="view-switch"')), markup.lastIndexOf('</article>'))
      .replace(/<div class="row-switch"[^>]*>.*?<\/div>/g, '')

  it("a link with view=new or view=old draws that side's own diff as the repository has it and names no other side, under its pressed button from the first draw of the pair", async () => {
    for (const [side, other] of [['new', 'old'], ['old', 'new']] as const) {
      const page = open(`${pair}&view=${side}`, stack)
      page.hold('compare')
      const early = await page.until((view) => pullOf(view).comparison !== null)
      expect(pairOf(early), side).toMatchObject({ old: { state: 'resolving' }, new: { state: 'resolving' }, result: { state: 'pending' } })
      expect(switchOf(draw(page)), side).toEqual(switchWith(side, ALL))
      page.release()

      const comparison = readyOf(await page.until(checked))
      expect(badOwnDiff(comparison, versions[side]), side).toEqual([])
      const markup = draw(page)
      expect(switchOf(markup), side).toEqual(switchWith(side, ALL))
      expect(drawnLines(markup), side).toEqual(ownLines(versions[side]))
      for (const head of headsOf(side, 'base', versions[side])) expect(markup, side).toContain(head)
      expect(files(markup), side).toContain(`<p class="section-note">${escaped(filesMean(side))}</p>`)
      expect(files(markup), side).not.toMatch(new RegExp(`\\b${other}\\b`))
      expect(page.navigation.writes, side).toEqual([])
    }
  })

  it('a press on each button draws that diff and writes one entry, a press on the pressed one writes none, and Back draws each page as it was without a request', async () => {
    const page = open(pair, stack)
    await page.until(checked)
    const drawn = [draw(page)]
    for (const view of ['new', 'old', 'interdiff'] as const) {
      pressView(page, view)
      await page.until(checked)
      drawn.push(draw(page))
      expect(switchOf(drawn[drawn.length - 1]), view).toEqual(switchWith(view, ALL))
    }
    expect(drawnLines(drawn[1])).toEqual(ownLines(versions.new))
    expect(drawnLines(drawn[2])).toEqual(ownLines(versions.old))
    expect(drawn[3]).toBe(drawn[0])
    pressView(page, 'interdiff')
    expect(page.navigation.entries).toEqual([pair, `${pair}&view=new`, `${pair}&view=old`, pair])

    const requests = page.fake.requests.length
    for (const before of [drawn[2], drawn[1], drawn[0]]) {
      expect(page.navigation.back()).toBe(true)
      await page.until(checked)
      expect(draw(page)).toBe(before)
    }
    expect(page.navigation.back()).toBe(false)
    expect(page.fake.requests).toHaveLength(requests)
  })

  it('a dropped commit\'s line opens that commit\'s own diff with only "old" enabled and marks the line, and Back draws the pushes again', async () => {
    const page = open(pair, stack)
    await page.until(checked)
    const before = draw(page)
    pressLine(page, 3)
    await page.until(checked)
    const markup = draw(page)
    const dropped = { base: S1, head: P2 }

    expect(switchOf(markup)).toEqual(switchWith('old', ['old']))
    expect(drawnLines(markup)).toEqual(ownLines(dropped))
    for (const head of headsOf('old', 'parent', dropped)) expect(markup).toContain(head)
    expect(files(markup)).not.toMatch(/\bnew\b/)
    const [, marked, ...others] = markup.slice(markup.indexOf('class="commit-list"')).split('aria-current="true"')
    expect(others).toEqual([])
    expect(marked.slice(0, marked.indexOf('</tr>'))).toContain(`>${shortSha(P2)}<`)
    expect(page.navigation.entries).toEqual([pair, `${pair}&onlyold=${P2}`])

    expect(page.navigation.back()).toBe(true)
    await page.until(checked)
    expect(draw(page)).toBe(before)
  })

  it('an added commit\'s line opens that commit\'s own diff with only "new" enabled', async () => {
    const page = open(pair, stack)
    await page.until(checked)
    pressLine(page, 2)
    await page.until(checked)
    const markup = draw(page)
    const added = { base: R2, head: R3 }

    expect(switchOf(markup)).toEqual(switchWith('new', ['new']))
    expect(drawnLines(markup)).toEqual(ownLines(added))
    for (const head of headsOf('new', 'parent', added)) expect(markup).toContain(head)
    expect(files(markup)).not.toMatch(/\bold\b/)
    expect(page.navigation.entries).toEqual([pair, `${pair}&only=${R3}`])
  })

  it('a paired line keeps the view the reader chose and every button enabled; a line without that side shows the side it has, and the pushes come back under the view chosen', async () => {
    const page = open(`${pair}&view=old`, stack)
    const shown = async () => {
      await page.until(checked)
      const markup = draw(page)
      return { buttons: switchOf(markup), lines: drawnLines(markup) }
    }
    await page.until(checked)
    pressLine(page, 1)
    expect(await shown()).toEqual({ buttons: switchWith('old', ALL), lines: ownLines({ base: P2, head: P3 }) })
    pressView(page, 'new')
    expect(await shown()).toEqual({ buttons: switchWith('new', ALL), lines: ownLines({ base: R1, head: R2 }) })
    pressView(page, 'interdiff')
    expect((await shown()).buttons).toEqual(switchWith('interdiff', ALL))
    expect(readyOf(page.session.getView()).commits).toEqual({ b1: P2, h1: P3, b2: R1, h2: R2 })

    pressView(page, 'old')
    await page.until(checked)
    pressLine(page, 2)
    expect(await shown()).toEqual({ buttons: switchWith('new', ['new']), lines: ownLines({ base: R2, head: R3 }) })
    pressLine(page, 2)
    expect(await shown()).toEqual({ buttons: switchWith('old', ALL), lines: ownLines(versions.old) })

    const focus = `${pair}&only=${R2}&onlyold=${P3}`
    expect(page.navigation.entries).toEqual([
      `${pair}&view=old`,
      `${focus}&view=old`,
      `${focus}&view=new`,
      focus,
      `${focus}&view=old`,
      `${pair}&only=${R3}&view=old`,
      `${pair}&view=old`,
    ])
  })

  it('a link to the "new" view of one commit draws it and says which commit it is also when GitHub no longer serves the old push; fails if the page says it is still finding the commit', async () => {
    const page = open(`${pair}&only=${R2}&onlyold=${P3}&view=new`, { ...stack, prepare: (fake) => fake.collect(P3) })
    const { old, focus } = pairOf(await page.rest())
    expect(old).toEqual({ state: 'unavailable' })
    if (focus?.state !== 'ready') throw new Error(`the focus is ${focus?.state ?? 'absent'}`)
    const markup = draw(page)

    expect(switchOf(markup)).toEqual(switchWith('new', ALL))
    expect(drawnLines(markup)).toEqual(ownLines({ base: R1, head: R2 }))
    expect(files(markup)).toContain(`${escaped(focusTitle(focus, 'new'))}</span> ${escaped(focusMethod('new'))}`)
    expect(focusTitle(focus, 'new')).toContain(shortSha(R2))
    expect(markup).not.toContain(escaped(FOCUS_PENDING))
  })

  it('with no old version only "new" is enabled and the files are the new push\'s own diff, whatever view the link asks for; a press on it writes nothing', async () => {
    for (const asked of ['', '&view=new', '&view=old']) {
      const page = open(`${link({ commit: R3, base: 'none' })}${asked}`, stack)
      await page.until(checked)
      const markup = draw(page)
      expect(switchOf(markup), asked).toEqual(switchWith('new', ['new']))
      expect(drawnLines(markup), asked).toEqual(ownLines(versions.new))
      expect(files(markup), asked).toContain(`<p class="section-note">${escaped(filesMean('new'))}</p>`)
      expect(files(markup), asked).not.toMatch(/\bold\b/)
      pressView(page, 'new')
      expect(page.navigation.writes, asked).toEqual([])
    }
  })
})

describe('a view asked for by a file of the list', () => {
  const stack = { heads: [P3, R3] }
  const pair = link({ commit: R3, base: P3 })
  const versions = { new: { base: M1, head: R3 }, old: { base: M0, head: P3 } }
  const asked = (view: ViewName) => (shown: View) => {
    const state = pairOf(shown).views[view]?.result.state
    return state !== undefined && state !== 'pending' && state !== 'loading'
  }

  it('is not there until asked for, then is the side\'s own diff as the repository has it, with no URL written', async () => {
    for (const side of ['new', 'old'] as const) {
      const page = open(pair, stack)
      await page.until(checked)
      expect(pairOf(page.session.getView()).views[side], side).toBeNull()
      page.session.loadView(side)
      const first = pairOf(page.session.getView()).views[side]
      expect(first?.result.state, side).not.toBe('ready')
      const { result, four } = pairOf(await page.until(asked(side))).views[side]!
      if (result.state !== 'ready') throw new Error(`the ${side} view is ${result.state}`)
      expect(badOwnDiff(result.comparison, versions[side]), side).toEqual([])
      expect(four, side).toEqual({ b1: versions[side].base, h1: versions[side].base, b2: versions[side].base, h2: versions[side].head })
      expect(page.navigation.writes, side).toEqual([])
    }
  })

  it('is the comparison a later press on the title line shows, and that press requests nothing', async () => {
    const page = open(pair, stack)
    await page.until(checked)
    page.session.loadView('old')
    const wanted = pairOf(await page.until(asked('old'))).views.old
    const requests = page.fake.requests.length
    pressView(page, 'old')
    const shown = pairOf(await page.rest())
    expect(shown.view.shown).toBe('old')
    expect(shown.result).toBe(wanted?.result)
    expect(shown.views.old).toBe(wanted)
    expect(page.fake.requests.length).toBe(requests)
  })

  it('asking for a view that is not available does nothing', async () => {
    const page = open(link({ commit: R3, base: 'none' }), stack)
    await page.until(checked)
    const [before, requests] = [page.session.getView(), page.fake.requests.length]
    page.session.loadView('interdiff')
    page.session.loadView('old')
    await page.rest()
    expect(page.session.getView()).toBe(before)
    expect(page.fake.requests.length).toBe(requests)
  })

  it('ends with the sides: a press on a line forgets it, and Back does not bring it back', async () => {
    const page = open(pair, stack)
    await page.until(checked)
    page.session.loadView('new')
    await page.until(asked('new'))
    pressLine(page, 0)
    await page.rest()
    expect(pairOf(page.session.getView()).views.new).toBeNull()
    expect(page.navigation.back()).toBe(true)
    await page.until(checked)
    expect(pairOf(page.session.getView()).views.new).toBeNull()
    expect(pairOf(page.session.getView()).view.shown).toBe('interdiff')
  })
})

// ---------------------------------------------------------------------------
// One file in three views. The first push edits src/keep.txt in place, edits
// docs/guide.txt and adds old/only.txt. The second, on M1, moves src/keep.txt
// to src/kept.txt with the same edit, removes README.md and adds
// fresh/new.txt. Both make the same edit of src/app.txt.
//
//   M0 --- M1
//    \      \-- V2   second push
//     \-- V1         first push

const without = (tree: Readonly<Record<string, string>>, ...paths: string[]) =>
  Object.fromEntries(Object.entries(tree).filter(([path]) => !paths.includes(path)))
const keepEdit = edit(lines(10), { 2: 'kept 2\n' })
const V1 = repo.add(
  { ...base, ...appEdit, 'src/keep.txt': keepEdit, 'docs/guide.txt': edit(lines(20), { 8: 'old 8\n' }), 'old/only.txt': lines(5) },
  { parents: [M0], message: 'rework', ...date(2) },
)
const V2 = repo.add(
  { ...without(upstream, 'src/keep.txt', 'README.md'), ...appEdit, 'src/kept.txt': keepEdit, 'fresh/new.txt': lines(6) },
  { parents: [M1], message: 'rework', ...date(2) },
)
const threeViews: PageOptions = { heads: [V1, V2], prepare: (fake) => fake.addRename(V2, 'src/keep.txt', 'src/kept.txt') }

const VIEWS = ['interdiff', 'new', 'old'] as const

/// Where each file of V1 and V2 is: its path at both bases (the target branch
/// moved none), at each head, and the pushes whose own diffs touch it.
interface FileAt {
  readonly base: string | null
  readonly old: string | null
  readonly new: string | null
  readonly touched: readonly ('old' | 'new')[]
}
const FILES: readonly FileAt[] = [
  { base: 'README.md', old: 'README.md', new: null, touched: ['new'] },
  { base: 'docs/guide.txt', old: 'docs/guide.txt', new: 'docs/guide.txt', touched: ['old'] },
  { base: null, old: null, new: 'fresh/new.txt', touched: ['new'] },
  { base: null, old: 'old/only.txt', new: null, touched: ['old'] },
  { base: 'src/app.txt', old: 'src/app.txt', new: 'src/app.txt', touched: ['old', 'new'] },
  { base: 'src/keep.txt', old: 'src/keep.txt', new: 'src/kept.txt', touched: ['old', 'new'] },
]

/// The file a row of `view` is, read from the repository's layout above,
/// not from the page's rule. Under an own diff the side stands in b2 and h2.
function fileOf(view: ViewName, { paths }: Row): FileAt {
  const head = (file: FileAt) => (view === 'old' ? file.old : file.new)
  const found = FILES.filter((file) =>
    view === 'interdiff'
      ? file.old === paths.old && file.new === paths.new
      : head(file) === paths.new && (paths.new !== null || file.base === paths.upstream),
  )
  expect(found, `${view} ${JSON.stringify(paths)}`).toHaveLength(1)
  return found[0]
}

function touches(view: ViewName, file: FileAt): boolean {
  return view === 'interdiff' ? file.touched.length > 0 : file.touched.includes(view)
}

/// The four commits of each view of V1 against V2.
const FOURS: Readonly<Record<ViewName, readonly CommitSha[]>> = { interdiff: [M0, V1, M1, V2], new: [M1, M1, M1, V2], old: [M0, M0, M0, V1] }
const inputFour = ({ old, new: next }: CompareInput) => [old.base, old.head, next.base, next.head]

/// A view's result has ended, one way or another.
const ended = (view: ViewName) => (shown: View) => {
  const state = pairOf(shown).views[view]?.result.state
  return state !== undefined && state !== 'pending' && state !== 'loading'
}

function readyRows(named: Extract<ComparisonView, { kind: 'named' }>, view: ViewName): readonly Row[] {
  const result = named.views[view]?.result
  if (result?.state !== 'ready') throw new Error(`the ${view} view is ${result?.state ?? 'not asked for'}`)
  return result.comparison.rows
}

/// The section of `page` with the reader's choices held in `held`, as its
/// own state would hold them: what the page's handlers store is kept there.
function heldSection(page: Page, held: { choices: RowChoices | null }) {
  const props = { ...sectionProps(page), stored: held.choices, setStored: (next: RowChoices) => void (held.choices = next) }
  const drawn = elementsOf(treeOf(ComparisonSectionBody, props))
  const [result] = drawn.filter((element) => 'rowViews' in element.props)
  const [group] = drawn.filter((element) => (element.type as { name?: string }).name === 'ViewSwitch')
  return {
    markup: renderToStaticMarkup(createElement(ComparisonSectionBody, props)),
    rowViews: (result.props as { rowViews: RowViews }).rowViews,
    pressDefault: (group.props as { onSelectView: (view: ViewName) => void }).onSelectView,
  }
}

/// The rows a drawn page shows, each from its `<article>` to its end.
function articlesOf(markup: string): string[] {
  return [...markup.matchAll(/<article class="file-row[^"]*" data-status="[^"]*">[\s\S]*?<\/article>/g)].map(([article]) => article)
}

const pathOfArticle = (article: string) => /<span class="file-path">([^<]*)<\/span>/.exec(article)?.[1]

describe('one file in three views', () => {
  const pair = link({ commit: V2, base: V1 })
  const times = (page: Page, view: ViewName) => page.compared.filter((input) => inputFour(input).join() === FOURS[view].join()).length

  /// The page under `shown`, at rest, with the other two views asked for and ended.
  const withAllViews = async (shown: ViewName) => {
    const page = open(`${pair}&view=${shown}`, threeViews)
    await page.until(checked)
    for (const view of VIEWS) if (view !== shown) page.session.loadView(view)
    for (const view of VIEWS) await page.until(ended(view))
    return page
  }

  it('under each default view, every row finds the row of the same file in each other view: the moved file at its own path on each side, and none in the view of a push that does not touch it', async () => {
    for (const shown of VIEWS) {
      const named = pairOf((await withAllViews(shown)).session.getView())
      for (const view of VIEWS) {
        const files = readyRows(named, view).map((row) => FILES.indexOf(fileOf(view, row)))
        const touched = FILES.flatMap((file, index) => (touches(view, file) ? [index] : []))
        expect([...files].sort(), `${shown}: ${view} has one row for each file its pushes touch`).toEqual(touched)
      }
      const lists = listsOf(named.views, shown, entriesOfResult(named.result))
      for (const entry of lists[shown] ?? []) {
        if (entry.row === null) throw new Error('a row of a finished comparison has no result')
        const file = fileOf(shown, entry.row)
        for (const view of VIEWS.filter((other) => other !== shown)) {
          const at = `${file.old ?? '-'} -> ${file.new ?? '-'}, from ${shown} to ${view}`
          const found = locate(sidesOf(shown, entry), view, lists)
          if (!touches(view, file)) expect(found, at).toEqual({ kind: 'absent' })
          else if (found.kind !== 'found' || found.entry.row === null) throw new Error(`${at}: ${found.kind}`)
          else expect(fileOf(view, found.entry.row), at).toBe(file)
        }
      }
    }
  })

  it('compares nothing for a view nobody asked for; a view asked for is compared once, and is what a press on the title line then shows, with no request', async () => {
    for (const shown of VIEWS) {
      for (const other of VIEWS.filter((view) => view !== shown)) {
        const page = open(`${pair}&view=${shown}`, threeViews)
        await page.until(checked)
        // The one line's check is the interdiff of its two commits: the whole pushes here.
        const unasked = VIEWS.filter((view) => view !== shown && view !== 'interdiff')
        for (const view of unasked) expect(times(page, view), `${shown}: ${view} unasked`).toBe(0)
        page.session.loadView(other)
        const asked = pairOf(await page.until(ended(other))).views[other]
        expect(asked?.four && Object.values(asked.four), `${shown}: ${other}`).toEqual(FOURS[other])
        expect(times(page, other), `${shown}: ${other} asked`).toBe(1)
        const requests = page.fake.requests.length
        pressView(page, other)
        const pressed = pairOf(await page.until(checked))
        expect(pressed.view.shown).toBe(other)
        expect(pressed.views[other], `${shown}: ${other} pressed`).toBe(asked)
        expect(pressed.result).toBe(asked?.result)
        expect(pressed.four).toBe(asked?.four)
        expect([times(page, other), page.fake.requests.length], `${shown}: ${other} pressed`).toEqual([1, requests])
      }
    }
  })

  it("a press on a row's switch, through the page's own handlers, asks for that view and draws that view's row of the same file in place, the fold's too, and changes nothing else; the title line ends it", async () => {
    const page = open(pair, threeViews)
    await page.until(checked)
    const held: { choices: RowChoices | null } = { choices: null }
    const plain = heldSection(page, held)
    const entries = entriesOfResult(pairOf(page.session.getView()).result)
    const at = (path: string) => entries.find((entry) => entry.planned.paths.new === path)!
    plain.rowViews.onFlip(at('src/kept.txt'), 'old', 'interdiff')
    heldSection(page, held).rowViews.onFlip(at('src/app.txt'), 'new', 'interdiff')
    expect(articlesOf(heldSection(page, held).markup).filter((article) => article.includes('aria-busy="true"'))).toHaveLength(2)
    await page.until(ended('old'))
    const flipped = pairOf(await page.until(ended('new')))
    for (const view of ['new', 'old'] as const) expect(times(page, view), view).toBe(1)

    const [before, after] = [articlesOf(plain.markup), articlesOf(heldSection(page, held).markup)]
    expect(after.map(pathOfArticle)).toEqual(before.map(pathOfArticle).map((path) => (path === 'src/kept.txt' ? 'src/keep.txt' : path)))
    const rowOf = (view: ViewName, path: string) => readyRows(flipped, view).find((row) => row.path === path)!
    const changed = new Map([[before.findIndex((article) => pathOfArticle(article) === 'src/kept.txt'), rowOf('old', 'src/keep.txt')], [before.findIndex((article) => pathOfArticle(article) === 'src/app.txt'), rowOf('new', 'src/app.txt')]])
    for (const [index, article] of after.entries()) {
      const row = changed.get(index)
      if (row === undefined) expect(article, pathOfArticle(article)).toBe(before[index])
      else expect([article.includes('data-status="changed"'), drawnLines(article).length > 1], row.path).toEqual([true, true])
    }
    const outside = (markup: string) => articlesOf(markup).reduce((rest, article) => rest.replace(article, '<article/>'), markup)
    expect(outside(heldSection(page, held).markup)).toBe(outside(plain.markup))

    heldSection(page, held).pressDefault('new')
    expect(held.choices?.overrides).toEqual({})
    const followed = articlesOf(heldSection(page, held).markup)
    expect(followed.map(pathOfArticle).sort()).toEqual(readyRows(pairOf(await page.rest()), 'new').map((row) => row.path).sort())
  })

  it('end when another commit or another push is chosen, and with them the sides the page keys its choices on; a press on the title line keeps both', async () => {
    const choices: readonly [string, (page: Page) => void][] = [
      ['a line of the commit list', (page) => pressLine(page, 0)],
      ['another old push', (page) => page.session.selectOld('none')],
      ['another new push', (page) => page.session.selectRow(0)],
    ]
    for (const [choice, choose] of choices) {
      const page = await withAllViews('interdiff')
      const before = pairOf(page.session.getView())
      pressView(page, 'new')
      const pressed = pairOf(await page.until(checked))
      expect([pressed.sides, pressed.views.old], 'a press on the title line').toEqual([before.sides, before.views.old])
      expect(pressed.views.old).toBe(before.views.old)
      choose(page)
      const after = pairOf(await page.rest())
      expect(after.sides, choice).not.toBe(before.sides)
      for (const view of VIEWS) if (view !== after.view.shown) expect(after.views[view], `${choice}: ${view}`).toBeNull()
    }
  })
})

// ---------------------------------------------------------------------------
// Rows in full. The target branch rewrites line 30 of src/long.txt. The first
// push rewrites its lines 10 and 50 and line 15 of src/other.txt; the second,
// on the new tip, rewrites lines 10 and 70, and line 15 of src/other.txt
// alike. So the interdiff of src/long.txt has a gap, lines 14 to 46, whose
// left numbers count in the old head except line 30's, in the new base.
//
//   GB --- GU          main
//    \      \-- GH2    second push
//     \-- GH1          first push

const LONG = lines(80, 'long')
const OTHER = { 'src/other.txt': edit(lines(30, 'other'), { 15: 'mine 15\n' }) }
const GB = repo.add({ 'src/long.txt': LONG, 'src/other.txt': lines(30, 'other') }, { message: 'start' })
const GU = repo.add({ 'src/long.txt': edit(LONG, { 30: 'main 30\n' }), 'src/other.txt': lines(30, 'other') }, { parents: [GB], message: 'main' })
const GH1 = repo.add({ 'src/long.txt': edit(LONG, { 10: 'old 10\n', 50: 'old 50\n' }), ...OTHER }, { parents: [GB], message: 'long', ...AUTHOR })
const GH2 = repo.add(
  { 'src/long.txt': edit(LONG, { 10: 'new 10\n', 30: 'main 30\n', 70: 'new 70\n' }), ...OTHER },
  { parents: [GU], message: 'long', ...AUTHOR },
)
const GAPS: PageOptions = { heads: [GH1, GH2], pull: { baseRefOid: GU } }
const gapsAt = (view: ViewName) => `${link({ commit: GH2, base: GH1 })}&view=${view}`

function hunksOf(row: Row): readonly Hunk[] {
  return (row.status === 'changed' || row.status === 'conflict') && row.delta.kind === 'lines' ? row.delta.hunks : []
}

function deltaOfRow(row: Row): Delta {
  if (row.status !== 'changed' && row.status !== 'conflict') throw new Error(`${row.path} is ${row.status}`)
  return row.delta
}

/// The left text and the right text of a delta.
function textsOf(delta: Delta): [string, string] {
  const all = delta.kind === 'lines' ? delta.hunks.flatMap((hunk) => hunk.lines) : []
  const side = (skip: string) => all.flatMap((line) => (line.op === skip ? [] : [line.text])).join('')
  return [side('added'), side('removed')]
}

/// The rows `keys` of `view` in full, once all have come back.
async function inFull(page: Page, view: ViewName, keys: readonly string[]): Promise<Row[]> {
  const full = (shown: View) => pairOf(shown).views[view]?.full ?? {}
  const shown = await page.until((current) => keys.every((key) => ['ready', 'failed'].includes(full(current)[key]?.state ?? '')))
  return keys.map((key) => {
    const one = full(shown)[key]
    if (one?.state !== 'ready' || one.row === null) throw new Error(`${key} in full is ${JSON.stringify(one)}`)
    return one.row
  })
}

/// Line `number` of the file at `[commit, path]`, without its terminator.
function lineAt([commit, path]: readonly [CommitSha | null, string], number: number): string | undefined {
  return commit === null ? undefined : (repo.textAt(commit, path) ?? '').split('\n')[number - 1]
}

/// The commit and path each number column of a drawn diff counts in, read from its heading's link.
function headingsOf(article: string): [CommitSha | null, string][] {
  const head = /<div class="hunks-head">([\s\S]*?)<\/div>/.exec(article)?.[1] ?? ''
  return [...head.matchAll(/href="https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/([0-9a-f]{40})\/([^"]+)"/g)].map(([, sha, path]) => [core.commitSha(sha), path])
}

interface DrawnLine {
  readonly left: number
  readonly mark: string
  readonly right: number
  readonly text: string
}

/// The lines drawn opened at `place` of a drawn diff, each as an unchanged line.
function openedAt(article: string, place: string): DrawnLine[] {
  const after = article.split(`<div class="hunk" data-place="${place}">`)[1] ?? ''
  const block = after.slice(0, after.indexOf('</div></div>'))
  const drawn = [
    ...block.matchAll(
      /<div class="hunk-line line-context"><span class="line-num">(\d+)<\/span>(?:<span class="line-num-mark"[^>]*>([^<]*)<\/span>)?<span class="line-num">(\d+)<\/span>(?:<span class="line-num-mark"[^>]*>[^<]*<\/span>)?<span class="line-sign"> <\/span><span class="line-code">([^<]*)<\/span>/g,
    ),
  ].map(([, left, mark, right, text]) => ({ left: Number(left), mark: mark ?? '', right: Number(right), text }))
  expect(drawn.length, `every line opened at ${place} is drawn unchanged`).toBe(occurrences(block, 'class="hunk-line'))
  return drawn
}

const rightNumbers = (hunk: Hunk) => hunk.lines.flatMap((line) => (line.op === 'removed' ? [] : [line.right.line]))

describe('a row asked for in full', () => {
  it('under each view holds every line of its file, each numbered as a real line, and is otherwise the row the comparison gave; one read per row asked for, none for another, and no request', async () => {
    for (const view of VIEWS) {
      const page = open(gapsAt(view), GAPS)
      const comparison = readyOf(await page.until(checked))
      const rows = comparison.rows.filter((row) => hunksOf(row).length > 0)
      expect(rows.map((row) => row.path), view).toEqual(view === 'interdiff' ? ['src/long.txt'] : ['src/long.txt', 'src/other.txt'])
      const requests = page.fake.requests.length
      const full: Row[] = []
      for (const row of rows) {
        expect(page.readInFull, `${view}: before ${row.path} is asked for`).toEqual(full.map((one) => one.key))
        page.session.loadRowInFull(view, row.key)
        const [whole] = await inFull(page, view, [row.key])
        const h2 = repo.textAt(comparison.commits.h2, row.path) ?? ''
        expect(hunksOf(whole), `${view} ${row.path}`).toHaveLength(1)
        expect(textsOf(deltaOfRow(whole)), `${view} ${row.path}`).toEqual([expectedText(h2, deltaOfRow(row)), h2])
        expect({ ...whole, delta: deltaOfRow(row) }, `${view} ${row.path}`).toEqual(row)
        full.push(whole)
      }
      expect(page.readInFull, view).toEqual(rows.map((row) => row.key))
      expect(badLineRefs(repo, { ...comparison, rows: full }), view).toEqual([])
      expect(page.fake.requests.length, view).toBe(requests)
    }
  })

  it("the lines a press on a gap opens on the page are the file's own at their numbers on both sides, the target branch's line marked as the new base's", async () => {
    for (const view of VIEWS) {
      const page = open(gapsAt(view), GAPS)
      const comparison = readyOf(await page.until(checked))
      const row = comparison.rows.find((one) => one.path === 'src/long.txt')!
      const [above, below] = hunksOf(row)
      const held: { choices: RowChoices | null } = { choices: null }
      const entry = entriesOfResult(pairOf(page.session.getView()).result).find((one) => one.planned.key === row.key)!
      heldSection(page, held).rowViews.onOpen(entry, view, row.key, 'delta', { ...CLOSED, gaps: [1] }, true)
      await inFull(page, view, [row.key])

      const article = articlesOf(heldSection(page, held).markup).find((one) => pathOfArticle(one) === row.path)!
      const [left, right] = headingsOf(article)
      const opened = openedAt(article, 'gap 1')
      const [from, to] = [rightNumbers(above).at(-1)! + 1, rightNumbers(below)[0] - 1]
      expect(opened.map((line) => line.right), view).toEqual(Array.from({ length: to - from + 1 }, (_, index) => from + index))
      const b2: [CommitSha, string] = [comparison.commits.b2, row.paths.upstream ?? '']
      for (const line of opened) {
        expect([lineAt(right, line.right), lineAt(line.mark === '' ? left : b2, line.left)], `${view} ${line.right}`).toEqual([line.text, line.text])
      }
      expect(opened.filter((line) => line.mark !== '').map((line) => line.text), view).toEqual(view === 'interdiff' ? ['main 30'] : [])
    }
  })

  it('ends with the sides: another old push forgets it, and Back reads it again only when asked', async () => {
    const page = open(gapsAt('interdiff'), GAPS)
    const row = readyOf(await page.until(checked)).rows.find((one) => one.path === 'src/long.txt')!
    page.session.loadRowInFull('interdiff', row.key)
    await inFull(page, 'interdiff', [row.key])
    const fullOf = (view: View) => VIEWS.map((name) => pairOf(view).views[name]?.full ?? {})
    page.session.selectOld('none')
    expect(fullOf(await page.until(checked))).toEqual([{}, {}, {}])
    expect(page.navigation.back()).toBe(true)
    expect(fullOf(await page.until(checked))).toEqual([{}, {}, {}])
    expect(page.readInFull).toEqual([row.key])
  })

})

// ---------------------------------------------------------------------------
// Random stacks: each commit rewrites one line, and its counterpart in the
// second push rewrites the same line the same way, the same line another
// way, or another line. Lines are five apart, so a merge conflicts exactly
// where two sides rewrote one line.

const SLOTS: readonly (readonly [path: string, line: number])[] = [
  ...[5, 10, 15, 20, 25].map((line) => ['src/app.txt', line] as const),
  ...[3, 8].map((line) => ['src/keep.txt', line] as const),
  ...[3, 8, 13, 18].map((line) => ['docs/guide.txt', line] as const),
]
const SLOT_PATHS = [...new Set(SLOTS.map(([path]) => path))]

interface StackLine {
  readonly old: CommitSha
  readonly new: CommitSha
  readonly oldParent: CommitSha
  readonly newParent: CommitSha
  readonly reworded: boolean
}

function randomStack(seed: number): StackLine[] {
  const next = random(seed)
  const slot = () => SLOTS[Math.floor(next() * SLOTS.length)]
  const rebased = next() < 0.75
  let oldFiles: Record<string, string> = base
  let newFiles: Record<string, string> = rebased ? upstream : base
  let oldParent = M0
  let newParent = rebased ? M1 : M0
  return Array.from({ length: 2 + Math.floor(next() * 3) }, (_, index) => {
    const [path, line] = slot()
    const how = next()
    const [newPath, newLine] = how < 0.8 ? [path, line] : slot()
    const words = (version: string) => `${version} ${seed}.${index}\n`
    oldFiles = { ...oldFiles, [path]: edit(oldFiles[path], { [line]: words('first') }) }
    newFiles = { ...newFiles, [newPath]: edit(newFiles[newPath], { [newLine]: words(how < 0.6 || how >= 0.8 ? 'first' : 'second') }) }
    const reworded = next() < 0.3
    const author = { authorName: 'Ada', authorEmail: 'ada@example.test', authorDate: `2026-02-01T00:${10 + index}:00Z` }
    const message = (body: string) => `commit ${seed}.${index}\n\n${body}`
    const made: StackLine = {
      old: repo.add(oldFiles, { parents: [oldParent], message: message('why'), ...author }),
      new: repo.add(newFiles, { parents: [newParent], message: message(reworded ? 'why, in other words' : 'why'), ...author }),
      oldParent,
      newParent,
      reworded,
    }
    oldParent = made.old
    newParent = made.new
    return made
  })
}

/// What the repository itself says of a line of the stack: whether moving
/// the old commit's change onto the new parent conflicts, and how many
/// lines the result differs from the new commit by.
function ownChange(line: StackLine): { readonly conflict: boolean; readonly differing: number } {
  let conflict = false
  let differing = 0
  for (const path of SLOT_PATHS) {
    const [from, to, onto, want] = [line.oldParent, line.old, line.newParent, line.new].map((commit) =>
      (repo.textAt(commit, path) ?? '').split('\n'),
    )
    from.forEach((before, at) => {
      const rewritten = to[at] !== before
      if (rewritten && onto[at] !== before && onto[at] !== to[at]) conflict = true
      if ((rewritten ? to[at] : onto[at]) !== want[at]) differing += 1
    })
  }
  return { conflict, differing }
}

describe('the checks of the commit list', () => {
  it('say of every rewritten commit what its own change became, as the repository has it, and are the comparison a click on the line shows (40 random stacks)', async () => {
    const found = new Set<string>()
    for (let seed = 1; seed <= 40; seed++) {
      const stack = randomStack(seed)
      const [oldHead, newHead] = [stack[stack.length - 1].old, stack[stack.length - 1].new]
      if (oldHead === newHead) continue
      const page = open(link({ commit: newHead, base: oldHead }), { heads: [oldHead, newHead] })
      const { pairs, checks } = linesOf(await page.until(checked))
      const notes = notesOf(draw(page))
      expect(pairs.map((pairing) => (pairing.kind === 'paired' ? [pairing.old.sha, pairing.new.sha] : pairing.kind)), `seed ${seed}`).toEqual(
        stack.map((line) => [line.old, line.new]),
      )
      expect(draw(page), `seed ${seed}`).not.toContain('<tr class="commit-message">')

      for (const [index, line] of stack.entries()) {
        const at = `seed ${seed}, line ${index}`
        const check = checks[index]
        expect(notes[index], at).toBe(pairingText(pairs[index], check))
        if (line.old === line.new) {
          expect([check, notes[index]], at).toEqual([{ state: 'none' }, 'same commit'])
          continue
        }
        if (check.state !== 'ready') throw new Error(`${at}: the check is ${check.state}`)
        const { conflict, differing } = ownChange(line)
        const expected = conflict ? 'conflict' : differing === 0 ? 'unchanged' : 'changed'
        expect(checkFound(check), at).toBe(expected)
        if (!conflict) expect([check.summary.added, check.summary.removed, notes[index].split(',')[0]], at).toEqual([
          differing,
          differing,
          differing === 0 ? 'unchanged' : `changed +${differing} -${differing}`,
        ])
        found.add(expected)

        const requests = page.fake.requests.length
        page.session.selectCommit(index)
        const alone = readyOf(page.session.getView())
        expect(page.fake.requests, at).toHaveLength(requests)
        expect(alone.commits, at).toEqual({ b1: line.oldParent, h1: line.old, b2: line.newParent, h2: line.new })
        expect(alone.summary, at).toBe(check.summary)
        expect(badAccounting(alone), at).toEqual([])
        expect(badLineRefs(repo, alone), at).toEqual([])
      }
      page.session.selectCommit(null)
      expect(pairOf(page.session.getView()).focus, `seed ${seed}`).toBeNull()
      page.session.dispose()
    }
    expect([...found].sort()).toEqual(['changed', 'conflict', 'unchanged'])
  })
})

describe('what GitHub will not give', () => {
  it('a head GitHub no longer serves disables its row, blocks the comparison and asks for no tree', async () => {
    const page = open(link({ commit: H3, base: H1 }), { prepare: (fake) => fake.collect(H1) })
    const view = await page.rest()
    const pair = pairOf(view)
    expect(pair.old).toEqual({ state: 'unavailable' })
    expect(pair.new.state).toBe('based')
    expect(pair.result).toEqual({ state: 'blocked' })
    expect(pair.four).toBeNull()
    expect(pullOf(view).history.shown?.rows.map((row) => row.enabled)).toEqual([false, true, true])
    expect(page.count('trees') + page.count('blobs')).toBe(0)

    const writes = page.navigation.writes.length
    page.session.selectRow(0)
    expect(page.navigation.writes).toHaveLength(writes)
    page.session.selectOld(H2)
    const after = await page.rest()
    expect(readyOf(after).commits).toEqual({ b1: M1, h1: H2, b2: M1, h2: H3 })
    expect(pullOf(after).history.shown?.rows.map((row) => row.enabled)).toEqual([false, true, true])
  })

  it('a rate limit in the middle of the tree walk shows the limit and no rows, then resumes by itself', async () => {
    const resetAt = NOW + 120_000
    const limited = {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetAt / 1000) },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
    }
    const page = open(link({ commit: H3, base: H1 }), {
      prepare: (fake) => fake.inject({ on: 'trees', after: 1, times: 4, respond: limited }),
    })
    const { result } = pairOf(await page.rest())
    expect(result).toEqual({
      state: 'failed',
      failure: { kind: 'rate-limited', resetAt },
      retryAt: resetAt + 1000,
      partial: null,
    })
    expect(pairOf(page.session.getView()).new.state).toBe('based')
    const before = page.count('trees')

    page.timers.advanceTo(resetAt + 999)
    await new Promise((resume) => setTimeout(resume, 5))
    expect(page.count('trees')).toBe(before)

    page.timers.advanceTo(resetAt + 1000)
    const comparison = readyOf(await page.rest())
    expect(comparison.commits).toEqual({ b1: M0, h1: H1, b2: M1, h2: H3 })
    expect(comparison.summary.counts).toEqual({ identical: 1, changed: 2, conflict: 0, 'not-compared': 0 })
    expect(badLineRefs(repo, comparison)).toEqual([])
    expect(page.count('compare')).toBe(2)
  })

  it('a rate limit that is over by this machine\'s clock and not by GitHub\'s is asked again once per wait, not as fast as GitHub refuses', async () => {
    // GitHub's quota resets in five minutes by its clock; this clock runs six minutes ahead.
    const resetAt = NOW - 60_000
    const limited = {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetAt / 1000) },
      body: JSON.stringify({ message: 'API rate limit exceeded' }),
    }
    const page = open(link({ commit: H3, base: H1 }), {
      prepare: (fake) => fake.inject({ on: 'compare', times: 1000, respond: limited }),
    })
    const failure = { state: 'failed', failure: { kind: 'rate-limited', resetAt }, retryAt: NOW + MIN_RETRY_WAIT_MS }
    expect(pairOf(await page.rest())).toMatchObject({ new: failure, old: failure, result: { state: 'blocked' } })
    await new Promise((resume) => setTimeout(resume, 5))
    expect([page.count('compare'), page.timers.pending]).toEqual([2, 1])

    page.timers.advanceTo(NOW + MIN_RETRY_WAIT_MS)
    await page.until((view) => pairOf(view).new.state === 'failed' && pairOf(view).old.state === 'failed')
    await new Promise((resume) => setTimeout(resume, 5))
    expect([page.count('compare'), page.timers.pending]).toEqual([4, 1])
  })
})

describe('signing out', () => {
  it('leaves nothing in the cache, also of a blob batch that had arrived and was still being checked', async () => {
    const inner = createMemoryStore()
    const written: (readonly [CacheKind, string])[] = []
    let emptied = false
    const late: CacheKind[] = []
    const store: CacheStore = {
      getMany: (kind, keys) => inner.getMany(kind, keys),
      putMany: (kind, entries) => {
        for (const [key] of entries) written.push([kind, key])
        if (emptied) late.push(kind)
        return inner.putMany(kind, entries)
      },
      clear: () => {
        emptied = true
        return inner.clear()
      },
    }
    const page = open(link({ commit: H3, base: H1 }), { store })
    page.hold('blobs')
    await page.until(() => page.count('blobs') === 1)
    // The answer is delivered and the reviewer signs out in the same turn.
    page.release()
    page.session.signOut()
    const turn = () => new Promise((resume) => setTimeout(resume, 0))
    for (let waited = 0; waited < 200 && !late.includes('blob'); waited++) await turn()
    for (let waited = 0; waited < 20; waited++) await turn()

    const kept = await Promise.all(written.map(async ([kind, key]) => (await inner.getMany(kind, [key]))[0] !== undefined))
    expect(written.filter((_, index) => kept[index]).map(([kind]) => kind)).toEqual([])
    expect(page.session.getView().hasToken).toBe(false)
  })
})

describe('the size budget', () => {
  it('a file over the budget is not compared and not fetched whole; "load anyway" compares it and nothing else again', async () => {
    const page = open(link({ commit: H3, base: H2 }), { maxBlobBytes: 1_000_000 })
    const first = readyOf(await page.rest())
    expect(rowsOf(first).filter((line) => !line.startsWith(' '))).toEqual([
      `identical ${DEEP}`,
      'not-compared fresh/big.txt',
      'identical src/app.txt',
    ])
    expect(first.summary.verdict).toBe('equal-where-compared')
    expect(page.count('blob-raw')).toBe(0)
    const row = first.rows[1]
    const reason = row.status === 'not-compared' ? row.reason : null
    if (reason?.kind !== 'too-large') throw new Error(`the row is ${row.status}, ${reason?.kind ?? 'no reason'}`)
    expect(reason.blobs.map((blob) => [blob.at, blob.size])).toEqual([['h2', new TextEncoder().encode(BIG).length]])

    const trees = page.count('trees')
    page.session.loadLarge(reason.blobs.map((blob) => blob.oid))
    expect(pairOf(page.session.getView()).result.state).toBe('loading')
    const second = readyOf(await page.rest())
    expect(rowsOf(second)).toEqual([`identical ${DEEP}`, 'changed fresh/big.txt', '  60000 lines', 'identical src/app.txt'])
    expect(badAccounting(second)).toEqual([])
    expect([page.count('trees'), page.count('blob-raw')]).toEqual([trees, 1])
  })

  it('"load anyway" on a file of a view asked for compares that view again with the file, after the page\'s own, and it stays asked for', async () => {
    const page = open(link({ commit: H3, base: H2 }), { maxBlobBytes: 1_000_000 })
    await page.until(checked)
    page.session.loadView('new')
    const ended = (view: View) => !['pending', 'loading'].includes(pairOf(view).views.new?.result.state ?? 'pending')
    const asked = pairOf(await page.until(ended)).views.new?.result
    if (asked?.state !== 'ready') throw new Error(`the new view is ${asked?.state ?? 'not asked for'}`)
    const big = asked.comparison.rows.find((row) => row.path === 'fresh/big.txt')
    if (big?.status !== 'not-compared' || big.reason.kind !== 'too-large') throw new Error(`fresh/big.txt is ${big?.status ?? 'absent'}`)
    page.session.loadLarge(big.reason.blobs.map((blob) => blob.oid))
    // The page's own comparison is compared again first; the view asked for waits for it.
    const pressed = pairOf(page.session.getView())
    expect([pressed.result.state, pressed.views.new?.result.state]).toEqual(['loading', 'pending'])
    const again = pairOf(await page.until((view) => checked(view) && ended(view))).views.new?.result
    if (again?.state !== 'ready') throw new Error(`the new view is ${again?.state ?? 'not asked for'}`)
    const compared = again.comparison.rows.find((row) => row.path === 'fresh/big.txt')
    if (compared?.status !== 'changed') throw new Error(`fresh/big.txt is ${compared?.status ?? 'absent'}`)
    expect(applyDelta('', compared.delta)).toBe(BIG)
    expect([...badLineRefs(repo, again.comparison), ...badAccounting(again.comparison)]).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// A file the target branch moved
//
//   M0 --- MV          main; MV moves src/keep.txt to lib/keep.txt and rewrites its line 2
//    \      \-- K2     second push: the edit of the app, and the file where main moved it
//     \-- D1           first push: edits the app and deletes src/keep.txt

const { 'src/keep.txt': keptFile, ...withoutKept } = base
const movedTree = { ...withoutKept, 'lib/keep.txt': edit(keptFile, { 2: 'main 2\n' }) }
const MV = repo.add(movedTree, { parents: [M0], message: 'move keep' })
const D1 = repo.add({ ...withoutKept, ...appEdit }, { parents: [M0], message: 'drop keep', ...date(9) })
const K2 = repo.add({ ...movedTree, ...appEdit }, { parents: [MV], message: 'drop keep', ...date(9) })

/// The compare requests that ask for a file list alone, as `from...to`.
function hintRequests(page: Page): string[] {
  return page.fake.requests.flatMap((request) => {
    const asked = /\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})\?per_page=1&page=1$/.exec(request.url)
    return asked ? [asked[1]] : []
  })
}

/// The pull request whose target tip is MV, with GitHub's file list naming the move.
const moved = {
  heads: [D1, K2],
  prepare: (fake: FakeGitHub) => {
    fake.addPullRequest(fixture([D1, K2], { baseRefOid: MV }))
    fake.addRename(MV, 'src/keep.txt', 'lib/keep.txt')
  },
}

describe('a file the target branch moved', () => {
  it('the old version deletes it and the new version keeps it: a conflict at the path it was moved to, never a pure rebase', async () => {
    const page = open(link({ commit: K2, base: D1 }), moved)
    const comparison = readyOf(await page.until(checked))
    expect(comparison.commits).toEqual({ b1: M0, h1: D1, b2: MV, h2: K2 })
    expect(comparison.upstreamRenamesFollowed).toBe(true)
    expect(comparison.rows.map((row) => `${row.status} ${row.path}`)).toEqual(['conflict lib/keep.txt', 'identical src/app.txt'])
    const [row] = comparison.rows
    if (row.status !== 'conflict') throw new Error(`the row is ${row.status}`)
    expect(row.paths).toEqual({ base: 'src/keep.txt', upstream: 'lib/keep.txt', old: null, new: 'lib/keep.txt' })
    expect(row.conflicts[0]).toMatchObject({ scope: 'file', sides: { v1: 'deleted', upstream: 'modified' } })
    expect(badLineRefs(repo, comparison)).toEqual([])

    const markup = draw(page)
    expect(markup).not.toContain('Pure rebase')
    expect(markup).toContain('data-status="conflict"')
    expect(markup).toContain(escaped(conflictTitle(row.conflicts[0], WHOLE)))
    // The target branch's change is numbered in the old base's file and in the new base's, each at its own path.
    const lines = renderToStaticMarkup(
      createElement(ConflictLines, { pr: PR, four: comparison.commits, paths: row.paths, item: row.conflicts[0], words: WHOLE }),
    )
    expect(lines).toContain(`/blob/${M0}/src/keep.txt`)
    expect(lines).toContain(`/blob/${MV}/lib/keep.txt`)
    expect(markup).not.toContain(`/blob/${MV}/src/keep.txt`)
    expect(lines).not.toContain(`/blob/${MV}/src/keep.txt`)
    expect(markup).not.toContain('not followed')
    expect(notesOf(markup)).toEqual(['conflict +10 -0'])
  })

  it('when GitHub cuts the list of what the target branch changed, the page says its renames were not followed', async () => {
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`wide/f${index}.txt`, 'x\n']))
    const wide = repo.add({ ...movedTree, ...many }, { parents: [M0], message: 'move keep, add many' })
    const head = repo.add({ ...movedTree, ...many, ...appEdit }, { parents: [wide], message: 'drop keep', ...date(9) })
    const page = open(link({ commit: head, base: D1 }), {
      prepare: (fake) => {
        fake.addPullRequest(fixture([D1, head], { baseRefOid: wide }))
        fake.addRename(wide, 'src/keep.txt', 'lib/keep.txt')
      },
    })
    const comparison = readyOf(await page.rest())
    expect(comparison.commits).toMatchObject({ b1: M0, b2: wide })
    expect(comparison.upstreamRenamesFollowed).toBe(false)
    expect(occurrences(draw(page), escaped(renamesNotFollowedText(comparison, WHOLE)!))).toBe(1)
  })
})

describe('the renames between two bases', () => {
  it('cost nothing unless a file a version touched is gone from the new base: then one request for that pair of bases, whoever compares on it', async () => {
    // Three lines on three pairs of bases, and every file the versions touch is in each new base.
    const plain = open(link({ commit: R3, base: S2 }), { heads: [S2, R3] })
    await plain.until(checked)
    for (const line of [0, 1, null]) {
      plain.session.selectCommit(line)
      await plain.until(checked)
    }
    expect(hintRequests(plain)).toEqual([])

    for (const search of [link({ commit: H3, base: H2 }), link({ commit: H3, base: 'none' })]) {
      const sameBase = open(search)
      await sameBase.until(checked)
      expect(hintRequests(sameBase), search).toEqual([])
    }

    // The whole versions, their one line and a focus on it stand on M0 and MV.
    const page = open(link({ commit: K2, base: D1 }), moved)
    await page.until(checked)
    page.session.selectCommit(0)
    await page.until(checked)
    page.session.selectOld('none')
    await page.until(checked)
    expect(page.navigation.back()).toBe(true)
    await page.until(checked)
    expect(hintRequests(page)).toEqual([`${M0}...${MV}`])
  })

  it('a failed request for them fails the comparison, and Retry compares', async () => {
    const page = open(link({ commit: K2, base: D1 }), {
      ...moved,
      prepare: (fake) => {
        moved.prepare(fake)
        // The two heads' own compare requests come first.
        fake.inject({ on: 'compare', after: 2, times: 1, respond: { status: 500 } })
      },
    })
    expect(pairOf(await page.rest()).result).toMatchObject({ state: 'failed', failure: { kind: 'http', status: 500 }, partial: null })
    page.session.retry()
    expect(readyOf(await page.rest()).summary.counts.conflict).toBe(1)
    expect(hintRequests(page)).toHaveLength(2)
  })
})
