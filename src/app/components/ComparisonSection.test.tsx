import { Fragment } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Row, RowStatus } from '../../core/types.ts'
import type { EpochMs } from '../../github/types.ts'
import type { ComparisonView, FocusView, ResultView, ViewName } from '../types.ts'
import { CommitList } from './CommitList.tsx'
import type { CommitListProps } from './CommitList.tsx'
import { ComparisonSection, ComparisonSectionBody } from './ComparisonSection.tsx'
import {
  FOUR,
  HOSTILE,
  HOSTILE_ESCAPED,
  PR,
  VIEW_NAMES,
  added,
  changedRow,
  commitInfo,
  comparisonOf,
  conflictItem,
  conflictRow,
  elementsOf,
  escaped,
  linesDelta,
  namedView,
  occurrences,
  ownFour,
  random,
  randomRows,
  removed,
  rowOf,
  rowViews,
  sha,
  shownView,
  treeOf,
} from './comparison-test-support.ts'
import type { NamedView, TreeNode } from './comparison-test-support.ts'
import { RetryButton } from './FailureNotice.tsx'
import { FileList } from './FileList.tsx'
import { shortSha } from './format.ts'
import {
  ALL_COMMITS,
  ALL_FILES,
  FILES_MEAN,
  FOCUSED,
  FOCUS_PENDING,
  METHOD,
  METHOD_NO_OLD,
  NEEDS_TOKEN,
  NOT_LOADED,
  NO_FILES,
  NO_OLD_VERSION,
  OUTSIDE_HISTORY,
  renamesNotFollowedText,
  UNCHANGED_SO_FAR,
  VIEW_CHOICE,
  WHOLE,
  behindText,
  conflictsMean,
  failureNotice,
  failureText,
  filesMean,
  filesTotalText,
  focusMethod,
  focusTitle,
  focusUnusableText,
  ownCommitsText,
  refusalText,
  resultText,
  statusCounts,
  tipText,
  unavailableText,
  unnamedText,
  upstreamShareText,
  verdictText,
  versionText,
  viewText,
  viewTitle,
} from './text.ts'

const noop = (): void => {}
const EQUAL = 'Pure rebase: no differences'
const CONFLICTS_MEAN = conflictsMean(WHOLE)
const SPINNER = 'class="spinner"'
/// A count of unchanged files, as the summary of a finished comparison prints it.
const UNCHANGED_COUNT = /\d+ (files? )?unchanged/
const STATUSES: readonly RowStatus[] = ['identical', 'changed', 'conflict', 'not-compared']

function draw(view: ComparisonView, hasToken = true): string {
  return renderToStaticMarkup(
    <ComparisonSection
      pr={PR}
      comparison={view}
      onSelectOld={noop}
      onSelectCommit={noop}
      onSelectView={noop}
      onLoadView={noop}
      onLoadRowInFull={noop}
      onCheckCommits={noop}
      onRetry={noop}
      onLoadLarge={noop}
      hasToken={hasToken}
    />,
  )
}

/// The element that draws the result, as the section hands it its props.
function resultElement(view: ComparisonView, callbacks: { onRetry?: () => void } = {}): TreeNode {
  const section = treeOf(ComparisonSectionBody, {
    pr: PR,
    comparison: view,
    onSelectOld: noop,
    onSelectCommit: noop,
    onSelectView: noop,
    onLoadView: noop,
    onCheckCommits: noop,
    onRetry: callbacks.onRetry ?? noop,
    onLoadLarge: noop,
    hasToken: true,
    stored: null,
    setStored: noop,
  })
  const [result] = elementsOf(section).filter((element) => (element.type as { name?: string }).name === 'Result')
  return result
}

function ready(rows: readonly Row[]): string {
  return draw(namedView({ state: 'ready', comparison: comparisonOf(rows) }))
}

/// The view of a comparison that names no old side: only the new side's own diff can be shown.
const NEW_ONLY = shownView('new', ['new'])

/// The part of the page under the "files" heading.
function filesOf(markup: string): string {
  return markup.slice(markup.indexOf('<section class="files"'))
}

/// The files under their title line: everything after the switch, whose three buttons are always there.
function underSwitch(markup: string): string {
  const files = filesOf(markup)
  return files.slice(files.indexOf('<p class="section-note"'))
}

/// The unchanged files' fold, from its opening tag to its closing one; '' when there is none.
function foldOf(markup: string): string {
  const fold = markup.indexOf('<details class="unchanged-files"')
  return fold === -1 ? '' : markup.slice(fold, markup.indexOf('</details>', fold))
}

/// The markup without the unchanged files' fold.
function outsideFold(markup: string): string {
  const fold = foldOf(markup)
  return fold === '' ? markup : markup.replace(fold, '')
}

/// The markup without the switch of any row: the names of the three views
/// are on every row and say nothing of the view shown.
function withoutRowSwitches(markup: string): string {
  return markup.replace(/<div class="row-switch"[^>]*>(<button[^>]*>[^<]*<\/button>)*<\/div>/g, '')
}

/// How many rows of each status the markup holds: drawn rows by their tag, unchanged ones by their row in the fold.
function rowsOnPage(markup: string): Record<RowStatus, number> {
  return {
    identical: occurrences(foldOf(markup), '<article class="file-row" data-status="identical"'),
    changed: occurrences(markup, '<article class="file-row" data-status="changed"'),
    conflict: occurrences(markup, '<article class="file-row" data-status="conflict"'),
    'not-compared': occurrences(markup, '<article class="file-row" data-status="not-compared"'),
  }
}

/// The number the summary line prints for each status; 0 for a status it leaves out.
function countsOnPage(markup: string): Record<RowStatus, number> {
  const counts: Record<RowStatus, number> = { identical: 0, changed: 0, conflict: 0, 'not-compared': 0 }
  for (const [, status, count] of markup.matchAll(/<span class="files-count" data-status="([a-z-]+)">(?: · )?(\d+)/g)) {
    counts[status as RowStatus] += Number(count)
  }
  for (const [, count] of markup.matchAll(/<details class="unchanged-files"><summary>(\d+)/g)) counts.identical += Number(count)
  return counts
}

describe('the summary accounts for every file', () => {
  it('prints one count for each status that has files, equal to the files on the page; a file in no count, or a count printed twice, falsifies it', () => {
    const next = random(3)
    for (let round = 0; round < 60; round += 1) {
      const rows = randomRows(next, 12)
      const comparison = comparisonOf(rows)
      const markup = ready(rows)
      const parts = statusCounts(comparison.summary)
      for (const part of parts) expect(occurrences(markup, `>${part.text}<`) + occurrences(markup, `> · ${part.text}<`)).toBe(1)
      // The total stands ahead of counts that share the line, so none reads as part of another.
      const total = filesTotalText(comparison.summary)
      expect(total === null).toBe(parts.length < 2)
      expect(occurrences(markup, `<span class="files-total">${rows.length} files:</span>`)).toBe(parts.length < 2 ? 0 : 1)
      expect(markup.includes(`>${NO_FILES}<`)).toBe(rows.length === 0)
      expect(countsOnPage(markup)).toEqual(comparison.summary.counts)
      const onPage = rowsOnPage(markup)
      expect(onPage).toEqual(comparison.summary.counts)
      expect(STATUSES.reduce((sum, status) => sum + onPage[status], 0)).toBe(rows.length)
    }
  })

  it('says "Pure rebase: no differences" only when every file is unchanged; the sentence beside any other file falsifies it', () => {
    const next = random(5)
    for (let round = 0; round < 80; round += 1) {
      const statuses = round % 4 === 0 ? (['identical'] as const) : round % 4 === 1 ? (['identical', 'not-compared'] as const) : STATUSES
      const rows = randomRows(next, 8, statuses)
      const allIdentical = rows.every((row) => row.status === 'identical')
      const markup = ready(rows)
      expect(markup.includes(EQUAL)).toBe(allIdentical)
      expect(markup.toLowerCase()).not.toContain('no changes')
    }
  })

  it('calls equal versions a pure rebase only when their bases differ; on one base it says they have the same content', () => {
    const rows = [rowOf('identical', 'a'), rowOf('identical', 'b')]
    const oneBase = { ...FOUR, b1: FOUR.b2 }
    const markup = draw(namedView({ state: 'ready', comparison: comparisonOf(rows, oneBase) }, { four: oneBase }))
    expect(markup).toContain('No differences: both versions have the same content')
    expect(markup).not.toContain('Pure rebase')
    expect(ready(rows)).not.toContain('same content')
  })

  it('reports rows that are not compared in place of equality when nothing else differs', () => {
    const rows = [rowOf('identical', 'a'), rowOf('not-compared', 'b'), rowOf('not-compared', 'c')]
    const markup = ready(rows)
    expect(markup).not.toContain(EQUAL)
    expect(markup).toContain(escaped(verdictText(comparisonOf(rows).summary, FOUR, WHOLE) ?? 'missing'))
    expect(occurrences(markup, '2 not compared')).toBe(1)
  })

  it('marks the sentence as the green one only when every file was compared and none differs; a green line over files not compared falsifies it', () => {
    const next = random(9)
    for (let round = 0; round < 80; round += 1) {
      const statuses = round % 3 === 0 ? (['identical'] as const) : round % 3 === 1 ? (['identical', 'not-compared'] as const) : STATUSES
      const rows = randomRows(next, 6, statuses)
      const markup = ready(rows)
      const allIdentical = rows.every((row) => row.status === 'identical')
      expect(markup.includes('data-verdict="equal"'), `round ${round}`).toBe(allIdentical)
      if (!allIdentical) expect(markup).not.toMatch(/class="result-verdict"(?! data-verdict="equal-where-compared")/)
    }
  })

  it('speaks of one side when there is no old version: an empty diff is the new version changing nothing, not two versions being the same', () => {
    const none = ownFour(FOUR.b2, FOUR.h2)
    const view = namedView(
      { state: 'ready', comparison: comparisonOf([], none) },
      { four: none, view: NEW_ONLY, selection: { new: { sha: FOUR.h2, row: 2 }, old: 'none' }, old: { state: 'empty', at: FOUR.b2 } },
    )
    const markup = draw(view)
    expect(markup).toContain('The new version changes nothing against its base')
    expect(markup).not.toMatch(/both versions|same content|Pure rebase/)
  })

  it("prints the line totals with the target branch's share, and says when renames were not followed", () => {
    const comparison = { ...comparisonOf([rowOf('changed', 'a')]), renamesFollowed: false }
    const summary = { ...comparison.summary, added: 5, addedFromUpstream: 2, removed: 3 }
    const markup = draw(namedView({ state: 'ready', comparison: { ...comparison, summary } }))
    const start = markup.indexOf('class="files-lines"')
    const lines = markup.slice(start, markup.indexOf('</div>', start))
    expect(lines).toContain('>+5<')
    expect(lines).toContain('>-3<')
    expect(lines).toContain(`>${upstreamShareText(summary, WHOLE)}<`)
    expect(occurrences(markup, escaped(renamesNotFollowedText(comparison, WHOLE)!))).toBe(1)
    const moved = { ...comparison, renamesFollowed: true, upstreamRenamesFollowed: false }
    expect(occurrences(draw(namedView({ state: 'ready', comparison: moved })), escaped(renamesNotFollowedText(moved, WHOLE)!))).toBe(1)
    const plain = ready([rowOf('changed', 'a')])
    expect(plain).not.toContain('not followed')
    expect(plain).not.toContain('from the target branch<')
    expect(ready([rowOf('identical', 'a')])).not.toContain('files-lines')
  })

  it('names the four commits once each: the head and the base of each version, with its commits and its distance from the target', () => {
    const view = namedView({ state: 'pending' })
    const markup = draw(view)
    const versions = markup.slice(markup.indexOf('class="versions"'), markup.indexOf('class="commit-list"'))
    for (const version of [view.old, view.new]) {
      if (version.state !== 'based') throw new Error('the fixture has two based versions')
      expect(versions).toContain(`${escaped(ownCommitsText(version))} <a`)
      expect(versions).toContain(`>${shortSha(version.version.base)}</a>`)
      // The tip stands on the page under its count, where a keyboard and a touch screen reach it; not in a title.
      expect(versions).toContain(`<details class="version-tip dim"><summary>${escaped(behindText(version))}</summary>${escaped(tipText(version.tip))}</details>`)
    }
    expect(versions).not.toContain('title=')
    expect(versions).toContain(`<option value="${FOUR.h1}" selected="">${shortSha(FOUR.h1)}</option>`)
    expect(versions).toContain(`>${shortSha(FOUR.h2)}</a>`)
    for (const role of ['b1', 'b2', 'h2'] as const) expect(occurrences(versions, `>${shortSha(FOUR[role])}<`)).toBe(1)
  })

  it('says once how the versions are compared, right under the title and above the versions', () => {
    const markup = draw(namedView({ state: 'pending' }))
    expect(occurrences(markup, escaped(METHOD))).toBe(1)
    expect(markup).toContain(`<h2>## comparison</h2><p class="section-note">${escaped(METHOD)}</p><div class="versions">`)
    expect(markup).not.toContain(escaped(METHOD_NO_OLD))
  })

  it('gives every section one shape: its title, one line that says what it holds, then its content', () => {
    const whole = draw(namedView({ state: 'ready', comparison: comparisonOf([rowOf('changed', 'a')]) }))
    // The title of the files shares its line with the switch; the line that says what they are comes right after.
    expect(whole).toMatch(/<div class="files-head"><h2>## files<\/h2><div class="view-switch"[^>]*>(<button[^>]*>[a-z]+<\/button>){3}<\/div><\/div><p class="section-note">/)
    expect(whole).toContain(`</div><p class="section-note">${escaped(FILES_MEAN)}</p>`)
    expect(occurrences(whole, 'class="section-note"')).toBe(3)
    for (const title of ['## comparison', '## commits', '## files']) {
      const after = whole.slice(whole.indexOf(`<h2>${title}</h2>`))
      expect(after.indexOf('class="section-note"'), title).toBeLessThan(after.indexOf('<h2>', 4) === -1 ? after.length : after.indexOf('<h2>', 4))
    }
  })

  it('explains what a conflict is once, and only in a comparison that has one', () => {
    const two = ready([rowOf('conflict', 'a'), rowOf('conflict', 'b'), rowOf('changed', 'c')])
    expect(occurrences(two, escaped(CONFLICTS_MEAN))).toBe(1)
    expect(two.indexOf(escaped(CONFLICTS_MEAN))).toBeLessThan(two.indexOf('<article'))
    expect(ready([rowOf('changed', 'c'), rowOf('identical', 'd')])).not.toContain(escaped(CONFLICTS_MEAN))
  })

  it('puts the commits above the files', () => {
    const markup = ready([rowOf('changed', 'a')])
    const commits = markup.indexOf('class="commit-list"')
    expect(commits).toBeGreaterThan(-1)
    expect(commits).toBeLessThan(markup.indexOf('<section class="files"'))
    expect(commits).toBeLessThan(markup.indexOf('class="files-summary"'))
  })
})

describe('a result that is not ready claims nothing', () => {
  const rows = [rowOf('changed', 'a'), rowOf('identical', 'b'), rowOf('conflict', 'c')]
  const planned = rows.map(({ key, path, paths }) => ({ key, path, paths }))
  const partial = { planned, rows: [rows[0], null, null] }
  const results: readonly ResultView[] = [
    { state: 'pending' },
    { state: 'blocked' },
    { state: 'loading', listings: 4, partial: null },
    { state: 'loading', listings: 9, partial },
    { state: 'failed', failure: { kind: 'network' }, retryAt: null, partial: null },
    { state: 'failed', failure: { kind: 'http', status: 502 }, retryAt: null, partial },
    { state: 'refused', refusal: { kind: 'tree-unknown', at: 'h1', commit: FOUR.h1, dir: 'src', why: 'missing' } },
  ]

  it('prints its own sentence and neither counts nor a verdict, in every state but ready', () => {
    for (const result of results) {
      const markup = draw(namedView(result))
      expect(markup).toContain(escaped(resultText(result, WHOLE)))
      expect(markup).not.toContain('class="files-count"')
      expect(markup).not.toContain('files-lines')
      expect(markup).not.toContain('result-verdict')
      expect(markup).not.toContain(EQUAL)
      expect(markup).not.toMatch(UNCHANGED_COUNT)
      expect(markup).not.toMatch(/no differences|nothing differs/i)
    }
  })

  it('shows a spinner under "files" exactly while the comparison is on its way; one beside a result that has stopped or finished falsifies it', () => {
    const waiting: Record<ResultView['state'], boolean> = {
      pending: true,
      loading: true,
      blocked: false,
      failed: false,
      refused: false,
      ready: false,
    }
    for (const result of [...results, { state: 'ready', comparison: comparisonOf(rows) } as const]) {
      expect(filesOf(draw(namedView(result))).includes(SPINNER), result.state).toBe(waiting[result.state])
    }
    expect(filesOf(draw(namedView({ state: 'ready', comparison: comparisonOf([]) })))).not.toContain(SPINNER)
  })

  it('lists an unchanged file that is in, without a count', () => {
    const some = { planned, rows: [rows[0], rows[1], null] }
    const markup = draw(namedView({ state: 'loading', listings: 9, partial: some }))
    expect(rowsOnPage(markup).identical).toBe(1)
    expect(markup).toContain(`<summary>${UNCHANGED_SO_FAR}</summary>`)
    expect(markup).not.toMatch(UNCHANGED_COUNT)
  })

  it('prints progress: directories read, then files compared of files in all, with a bar once the files are known', () => {
    const listing = draw(namedView(results[2]))
    expect(listing).toContain('Listing files: 4 directories read')
    expect(listing).not.toContain('class="progress"')
    const comparing = draw(namedView(results[3]))
    expect(comparing).toContain('Comparing files: 1 of 3 files')
    expect(comparing).toMatch(/class="progress-done" style="width:33\.3\d*%"/)
  })

  it('draws the rows that are in, and the others as "loading" or "not loaded", never as an empty diff', () => {
    const loading = draw(namedView(results[3]))
    const failed = draw(namedView(results[5]))
    for (const [markup, state, word] of [
      [loading, 'loading', 'loading'],
      [failed, 'not-loaded', 'not loaded'],
    ] as const) {
      expect(occurrences(markup, '<article class="file-row" data-status="changed"')).toBe(1)
      expect(occurrences(markup, `data-status="${state}"`)).toBe(2)
      expect(occurrences(markup, `<span class="status-tag status-unloaded">${word}</span>`)).toBe(2)
      expect(occurrences(markup, 'class="hunks"')).toBe(1)
      expect(markup).not.toContain('unchanged-files')
    }
    expect(failed).toContain(escaped(failureText({ kind: 'http', status: 502 }, true)))
    expect(failed).toContain('>Retry<')
  })

  it('prints a refusal as a refusal, with no file drawn', () => {
    const refused = results[6]
    const markup = draw(namedView(refused))
    if (refused.state === 'refused') expect(markup).toContain(escaped(refusalText(refused.refusal, WHOLE)))
    expect(markup).not.toContain('file-row')
  })

  it('offers Retry beside a refusal, for every reason, and retries when it is pressed', () => {
    for (const why of ['missing', 'mismatch', 'failed'] as const) {
      const refused: ResultView = { state: 'refused', refusal: { kind: 'tree-unknown', at: 'h1', commit: FOUR.h1, dir: 'src', why } }
      expect(occurrences(filesOf(draw(namedView(refused))), '>Retry</button>'), why).toBe(1)
      let retried = 0
      const result = resultElement(namedView(refused), { onRetry: () => (retried += 1) })
      const [retry] = elementsOf(treeOf(result.type, result.props)).filter((element) => element.type === RetryButton)
      ;(retry.props as unknown as { onRetry: () => void }).onRetry()
      expect(retried).toBe(1)
    }
  })

  it('keeps the file list at one place under the result while it loads, once it has failed and when it is ready, so a picked file and an opened panel outlive the change; a list at another place falsifies it', () => {
    const drawing: readonly ResultView[] = [results[3], results[5], { state: 'ready', comparison: comparisonOf(rows) }]
    const places = drawing.map((result) => {
      const element = resultElement(namedView(result))
      const drawn = treeOf(element.type, element.props) as unknown as TreeNode
      expect(drawn.type, result.state).toBe(Fragment)
      const children = drawn.props.children as readonly (TreeNode | null)[]
      expect(children, result.state).toHaveLength(2)
      return children.map((child) => (child === null ? null : [child.type, child.key]))
    })
    for (const place of places) expect(place[1]).toEqual([FileList, null])
    expect(new Set(places.map((place) => JSON.stringify(place.map((child) => child?.[1] ?? null)))).size).toBe(1)
    expect(places.map((place) => place[0]?.[0])).toEqual([places[0][0]?.[0], places[0][0]?.[0], places[0][0]?.[0]])
  })
})

describe('the heading and the versions', () => {
  it('offers "none" and every choice as the old head, and selects the current one', () => {
    const outside = sha('e')
    const view = namedView(
      { state: 'pending' },
      {
        oldChoices: [
          { sha: FOUR.h1, row: 1 },
          { sha: sha('9'), row: 0 },
          { sha: outside, row: null },
        ],
      },
    )
    const markup = draw(view)
    expect(markup).toContain(`<option value="none">${escaped(NO_OLD_VERSION)}</option>`)
    expect(markup).toContain(`<option value="${FOUR.h1}" selected="">2222222</option>`)
    expect(markup).toContain(`<option value="${sha('9')}">9999999</option>`)
    expect(markup).toContain(`<option value="${outside}">eeeeeee (${OUTSIDE_HISTORY})</option>`)
    expect(occurrences(markup, '<option')).toBe(4)
  })

  it('selects "none" for the empty old version and still lists an old head that is no choice', () => {
    const none = draw(
      namedView({ state: 'pending' }, { selection: { new: { sha: FOUR.h2, row: 2 }, old: 'none' }, old: { state: 'empty', at: FOUR.b2 } }),
    )
    expect(none).toContain('<option value="none" selected="">')
    expect(none).toContain(escaped(METHOD_NO_OLD))
    expect(none).not.toContain(escaped(METHOD))
    const unlisted = draw(namedView({ state: 'pending' }, { oldChoices: [] }))
    expect(unlisted).toContain(`<option value="${FOUR.h1}" selected="">2222222</option>`)
  })

  it('prints each state of a version: resolving, failed with its remedy, unavailable', () => {
    const resolving = draw(namedView({ state: 'pending' }, { old: { state: 'resolving' } }))
    const old = resolving.slice(resolving.indexOf('data-side="old"'), resolving.indexOf('data-side="new"'))
    expect(old).toContain(versionText({ state: 'resolving' }, FOUR.h1))
    expect(old).toContain(SPINNER)
    expect(resolving.slice(resolving.indexOf('data-side="new"'), resolving.indexOf('class="commit-list"')).includes(SPINNER)).toBe(false)
    const failed = draw(
      namedView({ state: 'blocked' }, { new: { state: 'failed', failure: { kind: 'network' }, retryAt: null } }),
    )
    expect(failed).toContain(`<span class="error">${NOT_LOADED}</span>`)
    expect(failed).toContain(escaped(failureText({ kind: 'network' }, true)))
    expect(failed).toContain('>Retry<')
    const unavailable = draw(namedView({ state: 'blocked' }, { old: { state: 'unavailable' } }))
    expect(unavailable).toContain(escaped(unavailableText(FOUR.h1)))
  })

  it('leaves a failure of the token to the token field: every part it stopped says that it is not loaded, and none repeats the sentence', () => {
    const refused = { state: 'failed', failure: { kind: 'unauthorized' }, retryAt: null } as const
    const view = namedView({ ...refused, partial: null }, { old: refused, new: refused, commits: refused })
    for (const hasToken of [false, true]) {
      const markup = draw(view, hasToken)
      expect(markup).not.toContain(NEEDS_TOKEN)
      expect(markup).not.toContain(failureText({ kind: 'unauthorized' }, true))
      expect(markup).not.toContain('role="alert"')
      expect(occurrences(markup, `<span class="error">${NOT_LOADED}</span>`)).toBe(2)
      expect(markup).toContain(escaped(resultText(view.result, WHOLE)))
    }
  })

  it('prints a failure that several parts share once, with one Retry, at the first of them; the others say only that they are not loaded', () => {
    const retryAt = 1_790_000_000_000 as EpochMs
    for (const failure of [{ kind: 'network' }, { kind: 'rate-limited', resetAt: retryAt }] as const) {
      const failed = { state: 'failed', failure, retryAt: failure.kind === 'network' ? null : retryAt } as const
      const view = namedView({ ...failed, partial: null }, { old: failed, new: failed, commits: failed })
      const markup = draw(view)
      const { sentence, retry } = failureNotice(failure, failed.retryAt, true)
      expect(occurrences(markup, escaped(sentence)), failure.kind).toBe(1)
      expect(occurrences(markup, '>Retry</button>'), failure.kind).toBe(1)
      expect(occurrences(markup, 'role="alert"'), failure.kind).toBe(1)
      if (retry !== null) expect(occurrences(markup, retry)).toBe(1)
      const old = markup.slice(markup.indexOf('data-side="old"'), markup.indexOf('data-side="new"'))
      expect(old).toContain(escaped(sentence))
      expect(occurrences(markup, `<span class="error">${NOT_LOADED}</span>`)).toBe(2)
    }
    // Two different failures are two sentences.
    const one = { state: 'failed', failure: { kind: 'network' }, retryAt: null } as const
    const other = { state: 'failed', failure: { kind: 'http', status: 502 }, retryAt: null } as const
    const two = draw(namedView({ state: 'blocked' }, { old: one, new: other }))
    expect(two).toContain(escaped(failureText(one.failure, true)))
    expect(two).toContain(escaped(failureText(other.failure, true)))
    expect(occurrences(two, '>Retry</button>')).toBe(2)
  })

  it('prints a head that is not a SHA as text and compares nothing', () => {
    const markup = draw({ kind: 'unnamed', param: 'base', text: HOSTILE })
    expect(markup).toContain(escaped(unnamedText('base', HOSTILE)))
    expect(markup).toContain(HOSTILE_ESCAPED)
    expect(markup).not.toContain('<img')
    expect(markup).not.toContain('<select')
  })

  it('prints the state of the commit list beside the comparison', () => {
    const retryAt = 1_790_000_000_000 as EpochMs
    const markup = draw(
      namedView({ state: 'pending' }, { commits: { state: 'failed', failure: { kind: 'rate-limited', resetAt: retryAt }, retryAt } }),
    )
    expect(markup).toContain(escaped(failureNotice({ kind: 'rate-limited', resetAt: retryAt }, retryAt, true).sentence))
    expect(markup).toContain('Retrying by itself at')
    expect(markup).not.toContain('it resets at')
  })

  it('leaves out a commit list that waits for a base that is not coming', () => {
    expect(draw(namedView({ state: 'pending' }))).toContain('class="commit-list"')
    expect(draw(namedView({ state: 'blocked' }, { old: { state: 'unavailable' } }))).not.toContain('class="commit-list"')
    const failed = { state: 'failed', failure: { kind: 'network' }, retryAt: null } as const
    expect(draw(namedView({ state: 'blocked' }, { commits: failed }))).toContain('class="commit-list"')
  })
})

describe('the file list', () => {
  function list(rows: readonly Row[]): string {
    return renderToStaticMarkup(<FileList pr={PR} four={FOUR} comparison={comparisonOf(rows)} rowViews={rowViews()} onLoadLarge={noop} />)
  }

  it('lists unchanged files under their count as rows of one header line each, and draws nothing under them', () => {
    const markup = list([rowOf('identical', 'same/one.ts'), rowOf('identical', 'same/two.ts')])
    expect(markup).toContain('<summary>2 files unchanged</summary>')
    const fold = foldOf(markup)
    for (const path of ['same/one.ts', 'same/two.ts']) expect(fold).toContain(`<span class="file-path">${path}</span>`)
    expect(occurrences(fold, '<article class="file-row" data-status="identical"><header')).toBe(2)
    expect(occurrences(fold, '</header></article>')).toBe(2)
    expect(markup).not.toContain('hunk')
    expect(outsideFold(markup)).not.toContain('<article')
    expect(markup).not.toContain('file-picker')
  })

  it('draws two rows that share a path as two rows, without a duplicate key', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(noop)
    const rows = [rowOf('changed', 'shared.ts', 'k1'), rowOf('conflict', 'shared.ts', 'k2'), rowOf('identical', 'shared.ts', 'k3')]
    const markup = list(rows)
    expect(occurrences(outsideFold(markup), '<article class="file-row"')).toBe(2)
    expect(occurrences(foldOf(markup), '<article class="file-row"')).toBe(1)
    expect(occurrences(markup, '<span class="file-entry-path">shared.ts</span>')).toBe(2)
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('names every drawn row in the picker, with its line counts or its flag', () => {
    const markup = list([rowOf('changed', 'a.ts'), rowOf('conflict', 'b.ts'), rowOf('not-compared', 'c.ts'), rowOf('identical', 'd.ts')])
    const picker = markup.slice(markup.indexOf('class="file-picker"'), markup.indexOf('<article', markup.indexOf('class="file-picker"')))
    expect(picker).toContain(`>${ALL_FILES}<`)
    expect(occurrences(picker, '<button')).toBe(4)
    expect(picker).toContain('+1')
    expect(picker).toContain('-1')
    expect(picker).toContain('>conflict<')
    expect(picker).toContain('>not compared<')
    expect(picker).not.toContain('d.ts')
  })

  it('offers no picker for a single drawn file: there is nothing to pick', () => {
    const markup = list([rowOf('changed', 'a.ts'), rowOf('identical', 'd.ts')])
    expect(markup).not.toContain('file-picker')
    expect(occurrences(outsideFold(markup), '<article class="file-row"')).toBe(1)
  })

  it('escapes a hostile path in the picker, the rows and the list of unchanged files', () => {
    const markup = list([rowOf('changed', HOSTILE, 'k1'), rowOf('conflict', HOSTILE, 'k2'), rowOf('identical', HOSTILE, 'k3')])
    expect(markup).not.toContain('<img')
    expect(occurrences(markup, HOSTILE_ESCAPED)).toBe(5)
  })
})

describe('a focus: one commit compared alone', () => {
  const next = commitInfo('c', 'New subject', '8')
  const old = commitInfo('a', 'Old subject', '7')
  const withOld: FocusView = { state: 'ready', new: next, old }
  const added: FocusView = { state: 'ready', new: next, old: null }
  const dropped: FocusView = { state: 'ready', new: null, old }
  const unusable: FocusView = { state: 'unusable', param: 'onlyold', text: 'abc', why: 'not-a-sha' }
  const rows = [rowOf('conflict', 'a'), rowOf('changed', 'b'), rowOf('not-compared', 'c'), rowOf('identical', 'd')]
  const compared: ResultView = { state: 'ready', comparison: comparisonOf(rows) }
  const OLD_ONLY = shownView('old', ['old'])

  function focusedOn(focus: FocusView | null, result: ResultView = compared, view: NamedView['view'] = shownView('interdiff')): string {
    return filesOf(draw(namedView(result, { focus, view })))
  }

  it('says under the title of the files which commit is looked at alone and which diff of it they are, in place of what the files of whole versions are', () => {
    const cases: readonly (readonly [FocusView, NamedView['view']])[] = [
      [withOld, shownView('interdiff')],
      [withOld, shownView('new')],
      [withOld, shownView('old')],
      [added, NEW_ONLY],
      [dropped, OLD_ONLY],
    ]
    for (const [focus, view] of cases) {
      if (focus.state !== 'ready') continue
      const files = focusedOn(focus, compared, view)
      const title = escaped(focusTitle(focus, view.shown))
      const method = escaped(focusMethod(view.shown))
      expect(files).toContain(`</div><p class="section-note" data-focus="ready"><span class="focus-title">${title}</span> ${method} <button`)
      expect(occurrences(files, title)).toBe(1)
      expect(occurrences(files, method)).toBe(1)
      for (const name of VIEW_NAMES) expect(files).not.toContain(escaped(filesMean(name)))
    }
    expect(focusedOn(withOld)).toContain('Only commit ccccccc, against aaaaaaa of the old version</span> rebased onto its new parent.')
    expect(focusedOn(added, compared, NEW_ONLY)).toContain('Only commit ccccccc:</span> its own diff against its parent. <button')
    expect(focusedOn(dropped, compared, OLD_ONLY)).toContain('Only commit aaaaaaa of the old version:</span> its own diff against its parent. <button')
    expect(focusedOn(null)).not.toContain('data-focus')
    expect(focusedOn(null)).toContain(escaped(FILES_MEAN))
  })

  it('names no old side under the switch for an added commit, and no new side for a dropped one: an empty diff is that one commit changing nothing', () => {
    const none = ownFour(FOUR.b2, FOUR.h2)
    const view = namedView(
      { state: 'ready', comparison: comparisonOf([], none) },
      { four: none, focus: added, view: NEW_ONLY, selection: { new: { sha: FOUR.h2, row: 2 }, old: 'none' }, old: { state: 'empty', at: FOUR.b2 } },
    )
    const markup = draw(view)
    expect(markup).toContain(escaped(METHOD_NO_OLD))
    expect(underSwitch(markup)).not.toMatch(/\bold\b/)
    expect(underSwitch(markup)).toContain('The new commit changes nothing against its parent')
    expect(underSwitch(markup)).not.toMatch(/both commits|same change/)
    const gone = ownFour(FOUR.b1, FOUR.h1)
    const lost = draw(namedView({ state: 'ready', comparison: comparisonOf([], gone) }, { four: gone, focus: dropped, view: OLD_ONLY }))
    expect(underSwitch(lost)).not.toMatch(/\bnew\b/)
    expect(underSwitch(lost)).toContain('The old commit changes nothing against its parent')
    expect(underSwitch(lost)).not.toMatch(/both commits|same change/)
  })

  it('speaks of commits and parents in every sentence under the notice; "old version", "new base" or "target branch" there falsifies it', () => {
    const rewritten = conflictRow('a', { kind: 'none' }, [conflictItem({ resolution: 'other' })])
    const opened: ResultView = { state: 'ready', comparison: comparisonOf([rewritten, ...rows.slice(1)]) }
    const files = focusedOn(withOld, opened)
    const under = files.slice(files.indexOf('class="files-summary"'))
    expect(under).not.toMatch(/\b(old|new) (version|base)\b|target branch|each version/)
    expect(under).toContain(escaped(conflictsMean(FOCUSED)))
    expect(under).toContain(`old parent ${shortSha(FOUR.b1)}`)
    expect(under).toContain(`new parent ${shortSha(FOUR.b2)}`)
    const whole = focusedOn(null, opened)
    expect(whole).not.toMatch(/\b(old|new) (commit|parent)\b|each commit/)
    expect(whole).toContain(`old base ${shortSha(FOUR.b1)}`)
  })

  it('keeps the versions, their introduction and the commit list as they are', () => {
    const markup = draw(namedView(compared, { focus: withOld }))
    expect(occurrences(markup, escaped(METHOD))).toBe(1)
    expect(markup).toContain(`>${shortSha(FOUR.h2)}</a>`)
    expect(markup.indexOf('class="commit-list"')).toBeLessThan(markup.indexOf('data-focus="ready"'))
  })

  it('says in the error colour why an unusable focus compares nothing, and adds no second sentence about the versions', () => {
    const files = focusedOn(unusable, { state: 'blocked' })
    expect(files).toContain(`<p class="section-note" data-focus="unusable"><span class="error">${escaped(focusUnusableText(unusable))}</span>`)
    expect(files).toContain('Nothing is compared.')
    expect(files).not.toContain('result-state')
    expect(files).not.toContain(SPINNER)
    expect(files).not.toContain('file-row')
  })

  it('says of a pending focus that the commit is being found, beside the way back, and of its result only that it is not compared yet: no version is said to be loading under two that have loaded', () => {
    const files = focusedOn({ state: 'pending' }, { state: 'pending' })
    expect(files).toContain(`<p class="section-note" data-focus="pending">${FOCUS_PENDING} <button type="button" class="all-commits">${ALL_COMMITS}</button></p>`)
    expect(files).toContain('</span> Not compared yet</p>')
    expect(occurrences(files, SPINNER)).toBe(1)
    const markup = draw(namedView({ state: 'pending' }, { focus: { state: 'pending' } }))
    expect(markup).not.toMatch(/versions? (is|are) (still )?loading/)
    expect(markup).toContain('2 commits on base')
  })

  it('offers "all commits" in the files of every focus state, and nowhere without a focus', () => {
    const states: readonly (readonly [FocusView, ResultView])[] = [
      [{ state: 'pending' }, { state: 'pending' }],
      [unusable, { state: 'blocked' }],
      [withOld, compared],
      [added, { state: 'loading', listings: 2, partial: null }],
      [dropped, compared],
    ]
    for (const [focus, result] of states) {
      expect(occurrences(focusedOn(focus, result), `class="all-commits">${ALL_COMMITS}</button>`), focus.state).toBe(1)
      // Once on the page: the commit list has no second one.
      expect(occurrences(draw(namedView(result, { focus })), ALL_COMMITS), focus.state).toBe(1)
    }
    expect(draw(namedView(compared))).not.toContain(ALL_COMMITS)
  })

  it('returns to the whole versions when "all commits" is pressed, and hands the commit list the same callbacks', () => {
    const calls: (number | null)[] = []
    let checks = 0
    const section = treeOf(ComparisonSectionBody, {
      pr: PR,
      comparison: namedView(compared, { focus: withOld }),
      onSelectOld: noop,
      onSelectCommit: (index: number | null) => calls.push(index),
      onSelectView: noop,
      onCheckCommits: () => (checks += 1),
      onRetry: noop,
      onLoadLarge: noop,
      hasToken: true,
      stored: null,
      setStored: noop,
    })
    const [notice] = elementsOf(section).filter((element) => (element.type as { name?: string }).name === 'FocusNotice')
    const [button] = elementsOf(treeOf(notice.type, notice.props)).filter((element) => element.type === 'button')
    button.props.onClick?.({})
    expect(calls).toEqual([null])
    const [list] = elementsOf(section).filter((element) => element.type === CommitList)
    const props = list.props as unknown as CommitListProps
    props.onSelectCommit(2)
    props.onCheckCommits()
    expect(calls).toEqual([null, 2])
    expect(checks).toBe(1)
    expect(props.focus).toBe(withOld)
  })
})

describe('the view switch', () => {
  const next = commitInfo('c', 'New subject', '8')
  const old = commitInfo('a', 'Old subject', '7')
  const rows = [rowOf('changed', 'b', 'b'), rowOf('identical', 'd')]
  const compared: ResultView = { state: 'ready', comparison: comparisonOf(rows) }
  /// Every set of views that can be available, the empty one of an unusable focus among them.
  const SUBSETS: readonly (readonly ViewName[])[] = Array.from({ length: 8 }, (_, bits) => VIEW_NAMES.filter((_, index) => (bits >> index) & 1))
  const FOCUSES: readonly (FocusView | null)[] = [
    null,
    { state: 'pending' },
    { state: 'unusable', param: 'only', text: 'abc', why: 'not-a-sha' },
    { state: 'ready', new: next, old },
    { state: 'ready', new: next, old: null },
    { state: 'ready', new: null, old },
  ]
  const RESULTS: readonly ResultView[] = [{ state: 'pending' }, { state: 'blocked' }, { state: 'loading', listings: 1, partial: null }, compared]

  interface Choice {
    readonly text: string
    readonly pressed: boolean
    readonly disabled: boolean
    readonly title: string
  }

  /// The buttons of the switch as the markup has them, in order.
  function choices(markup: string): Choice[] {
    const head = markup.slice(markup.indexOf('<div class="files-head">'), markup.indexOf('<p class="section-note"', markup.indexOf('<div class="files-head">')))
    const buttons = head.matchAll(/<button type="button" class="view-choice" aria-pressed="(true|false)"( disabled="")? title="([^"]*)">([^<]*)<\/button>/g)
    return [...buttons].map(([, pressed, disabled, title, text]) => ({ text, pressed: pressed === 'true', disabled: disabled !== undefined, title }))
  }

  it('stands on the title line of the files with all three views in one order, whatever is shown, available, focused or loaded; a button left out or moved falsifies it', () => {
    for (const focus of FOCUSES) {
      for (const result of RESULTS) {
        for (const available of SUBSETS) {
          for (const shown of VIEW_NAMES) {
            const markup = draw(namedView(result, { focus, view: shownView(shown, available) }))
            const state = `${focus?.state ?? 'whole'} ${result.state} ${shown} of [${available.join(' ')}]`
            expect(markup, state).toContain(`<div class="files-head"><h2>## files</h2><div class="view-switch" role="group" aria-label="${VIEW_CHOICE}"><button`)
            expect(choices(markup).map((choice) => choice.text), state).toEqual(['interdiff', 'new', 'old'])
            expect(occurrences(markup, 'class="view-choice"'), state).toBe(3)
          }
        }
      }
    }
  })

  it('presses the view shown and no other, and disables exactly the views that are not available', () => {
    for (const available of SUBSETS) {
      for (const shown of VIEW_NAMES) {
        const found = choices(draw(namedView(compared, { view: shownView(shown, available) })))
        const state = `${shown} of [${available.join(' ')}]`
        expect(found.map((choice) => choice.pressed), state).toEqual(VIEW_NAMES.map((name) => name === shown))
        expect(found.map((choice) => choice.disabled), state).toEqual(VIEW_NAMES.map((name) => !available.includes(name)))
      }
    }
  })

  it('says on each button what it shows, in the nouns of the mode: versions, or commits under a focus', () => {
    const whole = choices(draw(namedView(compared)))
    expect(whole.map((choice) => choice.title)).toEqual(VIEW_NAMES.map((name) => escaped(viewTitle(name, WHOLE))))
    expect(whole.map((choice) => choice.text)).toEqual(VIEW_NAMES.map(viewText))
    for (const focus of FOCUSES) {
      if (focus === null) continue
      const focused = choices(draw(namedView(compared, { focus })))
      expect(focused.map((choice) => choice.title), focus.state).toEqual(VIEW_NAMES.map((name) => escaped(viewTitle(name, FOCUSED))))
    }
    // The mode's nouns, not the view's: under "old" the interdiff button still names both sides.
    const underOld = choices(draw(namedView(compared, { view: shownView('old') })))
    expect(underOld.map((choice) => choice.title)).toEqual(whole.map((choice) => choice.title))
  })

  it('hands a press to onSelectView with the view of the button', () => {
    const calls: ViewName[] = []
    const section = treeOf(ComparisonSectionBody, {
      pr: PR,
      comparison: namedView(compared),
      onSelectOld: noop,
      onSelectCommit: noop,
      onSelectView: (view: ViewName) => calls.push(view),
      onLoadView: noop,
      onCheckCommits: noop,
      onRetry: noop,
      onLoadLarge: noop,
      hasToken: true,
      stored: null,
      setStored: noop,
    })
    const [viewSwitch] = elementsOf(section).filter((element) => (element.type as { name?: string }).name === 'ViewSwitch')
    const buttons = elementsOf(treeOf(viewSwitch.type, viewSwitch.props)).filter((element) => element.type === 'button')
    for (const button of buttons) button.props.onClick?.({})
    expect(calls).toEqual(['interdiff', 'new', 'old'])
  })

  it('says under the title of whole versions which diff the files are, once; with no old version the line is the new version\'s own and the page says it nowhere else', () => {
    for (const shown of VIEW_NAMES) {
      const files = filesOf(draw(namedView(compared, { view: shownView(shown) })))
      expect(files).toContain(`</div></div><p class="section-note">${escaped(filesMean(shown))}</p>`)
      expect(occurrences(files, 'class="section-note"')).toBe(1)
      for (const other of VIEW_NAMES) expect(occurrences(files, escaped(filesMean(other))), `${shown} ${other}`).toBe(other === shown ? 1 : 0)
    }
    const none = ownFour(FOUR.b2, FOUR.h2)
    const markup = draw(
      namedView(
        { state: 'ready', comparison: comparisonOf(rows, none) },
        { four: none, view: NEW_ONLY, selection: { new: { sha: FOUR.h2, row: 2 }, old: 'none' }, old: { state: 'empty', at: FOUR.b2 } },
      ),
    )
    expect(markup).toContain(escaped(METHOD_NO_OLD))
    expect(filesOf(markup)).toContain(`<p class="section-note">${escaped(filesMean('new'))}</p>`)
    // What the files are is said once on the page, by their own line.
    expect(occurrences(markup.toLowerCase(), escaped(filesMean('new')).toLowerCase())).toBe(1)
    expect(choices(markup).map((choice) => choice.disabled)).toEqual([true, false, true])
  })

  it('names the side shown in an own diff, in the column heads and in every sentence under the switch: "new" under "old", or "old" under "new", falsifies it', () => {
    // The lines' own text holds neither word.
    const delta = linesDelta([removed('before\n', 1), added('after\n', 1)])
    const lines = [changedRow('b', delta), changedRow('e', delta, [{ kind: 'added' }]), rowOf('identical', 'd')]
    const cases = [
      { side: 'old', other: 'new', four: ownFour(FOUR.b1, FOUR.h1) },
      { side: 'new', other: 'old', four: ownFour(FOUR.b2, FOUR.h2) },
    ] as const
    for (const { side, other, four } of cases) {
      const result: ResultView = { state: 'ready', comparison: comparisonOf(lines, four) }
      const whole = withoutRowSwitches(underSwitch(draw(namedView(result, { four, view: shownView(side) }))))
      expect(whole, side).toContain(`>${side} base ${shortSha(four.b2)}</a>`)
      expect(whole, side).toContain(`>${side} ${shortSha(four.h2)}</a>`)
      expect(whole, side).toContain('<span class="status-tag status-changed">created</span>')
      expect(whole, side).not.toMatch(new RegExp(`\\b${other}\\b`))
      const focus: FocusView = { state: 'ready', new: next, old }
      const one = withoutRowSwitches(underSwitch(draw(namedView(result, { four, focus, view: shownView(side) }))))
      expect(one, side).toContain(`>${side} parent ${shortSha(four.b2)}</a>`)
      expect(one, side).toContain(`>${side} ${shortSha(four.h2)}</a>`)
      expect(one.slice(one.indexOf('class="file-list"')), side).not.toMatch(new RegExp(`\\b${other}\\b|\\b(version|base)\\b`))
    }
    const empty = ownFour(FOUR.b1, FOUR.h1)
    const nothing = draw(namedView({ state: 'ready', comparison: comparisonOf([rowOf('identical', 'd')], empty) }, { four: empty, view: shownView('old') }))
    expect(underSwitch(nothing)).toContain('The old version changes nothing against its base')
  })
})
