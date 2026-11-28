import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CommitPairing, MessageLine } from '../../core/types.ts'
import type { CommitCheck, CommitsView, FocusView } from '../types.ts'
import { CommitList } from './CommitList.tsx'
import type { CommitListProps } from './CommitList.tsx'
import {
  HOSTILE,
  HOSTILE_ESCAPED,
  PR,
  commitInfo as commit,
  elementsOf,
  escaped,
  occurrences,
  pairedLine,
  random,
  sha,
  summaryOf,
  rowOf,
  treeOf,
} from './comparison-test-support.ts'
import {
  ALL_COMMITS,
  CHECK_EACH_COMMIT,
  CHECK_REFUSED,
  COMMITS_MEAN,
  NEW,
  OLD,
  REWRITTEN_MEANS,
  SAME_TREE_MEANS,
  commitsText,
  failureText,
  pairingText,
  unlistedCommitsText,
} from './text.ts'

const noop = (): void => {}
const NONE: CommitCheck = { state: 'none' }

function props(commits: CommitsView, focus: FocusView | null = null, extra: Partial<CommitListProps> = {}): CommitListProps {
  return { commits, focus, pr: PR, onSelectCommit: noop, onCheckCommits: noop, onRetry: noop, hasToken: true, printFailure: true, ...extra }
}

function draw(commits: CommitsView, focus: FocusView | null = null): string {
  return renderToStaticMarkup(<CommitList {...props(commits, focus)} />)
}

/// A ready list; a line without a check of its own has none.
function listOf(pairs: readonly CommitPairing[], checks: readonly CommitCheck[] = [], unlisted = { old: 0, new: 0 }): CommitsView {
  return { state: 'ready', pairs, checks: pairs.map((_, index) => checks[index] ?? NONE), unlisted }
}

/// The lines of the table body, each as its own markup: the line's row and,
/// for a reworded commit, the row of its message under it.
function bodyRows(markup: string): string[] {
  const body = markup.slice(markup.indexOf('<tbody>'), markup.indexOf('</tbody>'))
  return body.split('<tr class="commit-row').slice(1)
}

const PAIRS: readonly CommitPairing[] = [
  pairedLine(commit('a', 'Same'), commit('a', 'Same'), { sameTree: true }),
  pairedLine(commit('b', 'Old words\n\nlonger text'), commit('c', 'New words\n\nlonger text'), { reworded: true, reordered: true }),
  { kind: 'added', new: commit('d', 'Added') },
  { kind: 'dropped', old: commit('e', 'Dropped') },
]
const READY = listOf(PAIRS)

/// The note of each line as text, with the elements inside it removed.
function notesOf(markup: string): string[] {
  return [...markup.matchAll(/<td class="commit-note"[^>]*>(.*?)<\/td>/g)].map((match) => match[1].replace(/<[^>]*>/g, ''))
}

describe('the commit list', () => {
  it('says on every line what happened to its commit: same, rewritten, added or dropped; a line without words falsifies it', () => {
    const markup = draw(READY)
    expect(occurrences(markup, '<tr class="commit-row')).toBe(PAIRS.length)
    const notes = notesOf(markup)
    expect(notes).toEqual(PAIRS.map((pairing) => escaped(pairingText(pairing, NONE))))
    expect(notes).toEqual(['same commit', 'rewritten, reworded, reordered', 'added', 'dropped'])
    for (const kind of ['paired', 'added', 'dropped']) expect(markup).toContain(`data-kind="${kind}"`)
    expect(markup).toContain(`<th>${OLD}</th><th>${NEW}</th>`)
  })

  it('explains "rewritten" and "same tree" once each under the list, as text every reader can reach, and only when a line says the word', () => {
    const legend = (term: string, meaning: string): string =>
      `<p class="commit-legend dim"><span class="legend-term">${term}</span>: ${escaped(meaning)}</p>`
    const markup = draw(READY)
    expect(occurrences(markup, legend('rewritten', REWRITTEN_MEANS))).toBe(1)
    expect(markup.indexOf('</table>')).toBeLessThan(markup.indexOf('class="commit-legend'))
    expect(markup).not.toContain(escaped(SAME_TREE_MEANS))
    const amended = pairedLine(commit('a', 'One'), commit('b', 'Two'), { reworded: true, sameTree: true })
    const twice = draw(listOf([amended, amended]))
    expect(occurrences(twice, legend('same tree', SAME_TREE_MEANS))).toBe(1)
    expect(occurrences(twice, legend('rewritten', REWRITTEN_MEANS))).toBe(1)
    expect(draw(listOf([PAIRS[0], PAIRS[2], PAIRS[3]]))).not.toContain('commit-legend')
    // A title is out of reach of a keyboard, a touch screen and a screen reader.
    for (const each of [markup, twice]) expect(each).not.toMatch(/<(td|span|p)[^>]* title=/)
  })

  it('shows a spinner while the list is on its way, and none once it is in or has failed', () => {
    const spinner = 'class="spinner"'
    expect(draw({ state: 'pending' })).toContain(spinner)
    expect(draw({ state: 'loading' })).toContain(spinner)
    expect(draw(READY)).not.toContain(spinner)
    expect(draw(listOf([]))).not.toContain(spinner)
    expect(draw({ state: 'failed', failure: { kind: 'network' }, retryAt: null })).not.toContain(spinner)
  })

  it('prints the short ids of both sides, linked to their commits, and an empty cell for a missing side', () => {
    const markup = draw(READY)
    for (const digit of ['a', 'b', 'c', 'd', 'e']) {
      expect(markup).toContain(`href="https://github.com/example/repo/commit/${sha(digit)}"`)
      expect(markup).toContain(`>${digit.repeat(7)}</a>`)
    }
    expect(occurrences(markup, '<td class="commit-sha"></td>')).toBe(2)
  })

  it('prints the subject and not the body, and the old subject of a reworded commit', () => {
    const markup = draw(READY)
    expect(markup).toContain('New words')
    expect(markup).toContain('Old words')
    expect(markup).not.toContain('longer text')
  })

  it('prints a sentence in place of the list for every state without lines', () => {
    const states: readonly CommitsView[] = [
      { state: 'pending' },
      { state: 'loading' },
      { state: 'failed', failure: { kind: 'network' }, retryAt: null },
      listOf([]),
    ]
    for (const state of states) {
      const markup = draw(state)
      expect(markup).toContain(escaped(commitsText(state) ?? 'missing'))
      expect(markup).not.toContain('<table')
    }
    expect(draw(states[2])).toContain(escaped(failureText({ kind: 'network' }, true)))
  })

  it('says how many older commits are not listed, once, above the lines, exactly when a version has some', () => {
    const cut = unlistedCommitsText({ old: 0, new: 300 })!
    const markup = draw(listOf(PAIRS, [], { old: 0, new: 300 }))
    expect(occurrences(markup, escaped(cut))).toBe(1)
    expect(markup.indexOf(escaped(cut))).toBeLessThan(markup.indexOf('<table'))
    expect(draw(listOf(PAIRS))).not.toContain('not listed')
  })

  it('prints a hostile commit message as text', () => {
    const markup = draw(listOf([{ kind: 'added', new: commit('a', HOSTILE) }]))
    expect(markup).toContain(HOSTILE_ESCAPED)
    expect(markup).not.toContain('<img')
  })
})

/// A click on the list as the table body's handler sees it: the element
/// under the pointer, by the line it is in and by what else encloses it.
/// The row of a message is not the row of its line: it carries no `data-commit`.
function clickIn(line: string | null, inside: 'subject' | 'link' | 'message' = 'subject') {
  return {
    target: {
      closest: (selector: string) => {
        if (selector === 'a') return inside === 'link' ? {} : null
        if (selector === 'tr[data-commit]' && line !== null && inside !== 'message') {
          return { getAttribute: (name: string) => (name === 'data-commit' ? line : null) }
        }
        return null
      },
    },
  }
}

/// The focus a press on the line asks for: the commits the line has.
function focusOn(pairing: CommitPairing): FocusView {
  return {
    state: 'ready',
    new: pairing.kind === 'dropped' ? null : pairing.new,
    old: pairing.kind === 'added' ? null : pairing.old,
  }
}

describe('selecting a commit', () => {
  it('makes every line selectable under its own index, a dropped one like any other; a line without its button falsifies it (200 random lists)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed)
      const pairs: CommitPairing[] = Array.from({ length: 1 + Math.floor(next() * 8) }, (_, index) => {
        const kind = next()
        const digit = (index + 1).toString(16)
        if (kind < 0.3) return { kind: 'dropped', old: commit(digit, 'Dropped') }
        if (kind < 0.6) return { kind: 'added', new: commit(digit, 'Added') }
        return pairedLine(commit('f', 'Old'), commit(digit, 'New'))
      })
      const rows = bodyRows(draw(listOf(pairs)))
      expect(rows).toHaveLength(pairs.length)
      pairs.forEach((pairing, index) => {
        const line = `seed ${seed}, line ${index}, ${pairing.kind}`
        expect(occurrences(rows[index], 'data-commit='), line).toBe(1)
        expect(rows[index], line).toContain(`data-commit="${index}"`)
        expect(occurrences(rows[index], '<button type="button" class="row-button"'), line).toBe(1)
        expect(rows[index].startsWith(' clickable"'), line).toBe(true)
      })
    }
  })

  it('reports a click by the index of its line, null for the focused line, and nothing for a link or an open message', () => {
    const calls: (number | null)[] = []
    const tree = treeOf(CommitList, props(READY, focusOn(PAIRS[1]), { onSelectCommit: (index) => calls.push(index) }))
    const [body] = elementsOf(tree).filter((element) => element.type === 'tbody')
    body.props.onClick?.(clickIn('0'))
    body.props.onClick?.(clickIn('2'))
    body.props.onClick?.(clickIn('1'))
    body.props.onClick?.(clickIn('3'))
    body.props.onClick?.(clickIn('2', 'link'))
    body.props.onClick?.(clickIn('1', 'message'))
    body.props.onClick?.(clickIn(null))
    expect(calls).toEqual([0, 2, null, 3])
  })

  it('returns to the whole versions on a second press of a focused dropped line, as of any other', () => {
    const calls: (number | null)[] = []
    const tree = treeOf(CommitList, props(READY, focusOn(PAIRS[3]), { onSelectCommit: (index) => calls.push(index) }))
    const [body] = elementsOf(tree).filter((element) => element.type === 'tbody')
    body.props.onClick?.(clickIn('3'))
    body.props.onClick?.(clickIn('2'))
    expect(calls).toEqual([null, 2])
  })

  it('marks the line of the focused commits and no other, a dropped line when the focus has its commit and no new one; without a ready focus no line is marked', () => {
    PAIRS.forEach((pairing, index) => {
      const rows = bodyRows(draw(READY, focusOn(pairing)))
      rows.forEach((row, at) => {
        expect(row.includes('aria-current="true"'), `focus ${index}, line ${at}`).toBe(at === index)
        expect(row.includes('focused'), `focus ${index}, line ${at}`).toBe(at === index)
      })
    })
    const unmarked: readonly (FocusView | null)[] = [
      null,
      { state: 'pending' },
      { state: 'unusable', param: 'only', text: 'abc', why: 'not-a-sha' },
      { state: 'ready', new: commit('9', 'Elsewhere', '8'), old: null },
      { state: 'ready', new: null, old: commit('9', 'Elsewhere', '8') },
      // The focus has a new commit, so its line is that commit's: the dropped commit beside it marks nothing.
      { state: 'ready', new: commit('9', 'Elsewhere', '8'), old: commit('e', 'Dropped') },
      { state: 'ready', new: null, old: null },
    ]
    for (const focus of unmarked) expect(draw(READY, focus)).not.toContain('aria-current')
  })

  it('finds the line of a focus by its new commit, and by its old commit only when it has no new one', () => {
    const marked = (focus: FocusView): number[] =>
      bodyRows(draw(READY, focus)).flatMap((row, index) => (row.includes('aria-current="true"') ? [index] : []))
    expect(marked({ state: 'ready', new: commit('c', 'New words'), old: commit('e', 'Dropped') })).toEqual([1])
    expect(marked({ state: 'ready', new: null, old: commit('b', 'Old words') })).toEqual([1])
    expect(marked({ state: 'ready', new: null, old: commit('e', 'Dropped') })).toEqual([3])
    // A commit of the new version is no line's old commit.
    expect(marked({ state: 'ready', new: null, old: commit('d', 'Added') })).toEqual([])
  })

  it('has no "all commits" of its own: the control stands once, beside the notice of the focus, and a second press on the focused line does the same', () => {
    const focuses: readonly (FocusView | null)[] = [
      null,
      { state: 'pending' },
      { state: 'unusable', param: 'only', text: 'abc', why: 'no-parent' },
      focusOn(PAIRS[2]),
    ]
    for (const focus of focuses) {
      expect(draw(READY, focus)).not.toContain(ALL_COMMITS)
      expect(draw({ state: 'loading' }, focus)).not.toContain(ALL_COMMITS)
    }
    const calls: (number | null)[] = []
    const tree = treeOf(CommitList, props(READY, focusOn(PAIRS[2]), { onSelectCommit: (index) => calls.push(index) }))
    const [body] = elementsOf(tree).filter((element) => element.type === 'tbody')
    body.props.onClick?.(clickIn('2'))
    expect(calls).toEqual([null])
  })
})

describe('commit checks', () => {
  const rewritten = pairedLine(commit('b', 'Subject'), commit('c', 'Subject'), { reordered: true })
  const found = (...statuses: Parameters<typeof rowOf>[0][]): CommitCheck => ({
    state: 'ready',
    summary: summaryOf(statuses.map((status, index) => rowOf(status, `file-${index}`))),
  })
  const CHECKS: Record<CommitCheck['state'], CommitCheck> = {
    none: NONE,
    'not-asked': { state: 'not-asked' },
    loading: { state: 'loading' },
    failed: { state: 'failed', failure: { kind: 'network' } },
    refused: { state: 'refused' },
    ready: found('changed', 'identical'),
  }
  const states = Object.keys(CHECKS) as CommitCheck['state'][]

  function lineOf(check: CommitCheck): string {
    return bodyRows(draw(listOf([rewritten], [check])))[0]
  }

  it('says in the note what the check of a rewritten line found, in place of "rewritten", and keeps what else is known after it', () => {
    const NOTES: Record<CommitCheck['state'], string> = {
      none: 'rewritten, reordered',
      'not-asked': 'rewritten, reordered',
      loading: 'rewritten, reordered',
      failed: 'not checked, reordered',
      refused: 'not checked, reordered',
      ready: 'changed +1 -1, reordered',
    }
    for (const state of states) expect(notesOf(lineOf(CHECKS[state])), state).toEqual([NOTES[state]])
    expect(notesOf(lineOf(found('identical', 'identical')))).toEqual(['unchanged, reordered'])
    expect(notesOf(lineOf(found('conflict', 'changed', 'not-compared')))).toEqual(['conflict +1 -1, 1 file not compared, reordered'])
    expect(notesOf(lineOf(found('identical', 'not-compared')))).toEqual(['1 file not compared, reordered'])
    for (const state of states) expect(notesOf(lineOf(CHECKS[state]))).toEqual([pairingText(rewritten, CHECKS[state])])
  })

  it('draws a conflict in the conflict colour: the mark is on a line exactly when a file of its check has conflicts', () => {
    expect(lineOf(found('conflict', 'changed'))).toContain('data-found="conflict"')
    expect(lineOf(found('changed', 'identical'))).toContain('data-found="changed"')
    for (const state of states) expect(lineOf(CHECKS[state]), state).not.toContain('data-found="conflict"')
    expect(lineOf(found('identical'))).not.toContain('data-found="conflict"')
  })

  it('shows a spinner beside "rewritten" exactly while the line is being checked', () => {
    for (const state of states) expect(lineOf(CHECKS[state]).includes('class="spinner"'), state).toBe(state === 'loading')
  })

  it('explains "rewritten" under a list that says it and is not being checked; while checks run the word is about to go, and explaining it would move the page when they end', () => {
    for (const state of states) {
      const markup = draw(listOf([rewritten], [CHECKS[state]]))
      const says = notesOf(markup)[0].startsWith('rewritten')
      expect(markup.includes(escaped(REWRITTEN_MEANS)), state).toBe(says && state !== 'loading')
    }
    const stillRunning = draw(listOf([rewritten, rewritten], [CHECKS['not-asked'], CHECKS.loading]))
    expect(stillRunning).not.toContain(escaped(REWRITTEN_MEANS))
  })

  it('keeps the two numbers of a line count on one line: they stand in one element that does not wrap, and the note still reads as its sentence', () => {
    const line = lineOf(found('conflict', 'changed', 'not-compared'))
    expect(line).toContain(
      '<span class="commit-check" data-found="conflict">conflict</span> <span class="line-counts"><span class="file-stat file-stat-add">+1</span> <span class="file-stat file-stat-del">-1</span></span>, 1 file not compared, reordered',
    )
    for (const state of states) {
      expect(lineOf(CHECKS[state]).replace(/<span class="line-counts">.*?<\/span><\/span>/g, ''), state).not.toMatch(/[+-]\d/)
    }
  })

  it('says why a check could not be made, once, on the heading\'s line, with Retry; a list whose lines read "not checked" with nothing to press falsifies it', () => {
    const head = (markup: string): string => markup.slice(markup.indexOf('class="commit-head"'), markup.indexOf('<div class="commit-table-wrapper"'))
    for (const state of states) {
      const markup = draw(listOf([rewritten, rewritten, PAIRS[2]], [CHECKS[state], CHECKS[state], NONE]))
      const stopped = state === 'failed' || state === 'refused'
      expect(notesOf(markup).some((note) => note.startsWith('not checked')), state).toBe(stopped)
      expect(occurrences(head(markup), '>Retry</button>'), state).toBe(stopped ? 1 : 0)
      expect(occurrences(markup, 'role="alert"'), state).toBe(stopped ? 1 : 0)
      const reason = state === 'failed' ? failureText({ kind: 'network' }, true) : CHECK_REFUSED
      expect(occurrences(head(markup), escaped(reason)), state).toBe(stopped ? 1 : 0)
    }
    // A failure says more than a refusal, and one Retry covers both.
    const both = draw(listOf([rewritten, rewritten], [CHECKS.refused, CHECKS.failed]))
    expect(head(both)).toContain(escaped(failureText({ kind: 'network' }, true)))
    expect(head(both)).not.toContain(CHECK_REFUSED)
    expect(occurrences(both, '>Retry</button>')).toBe(1)
  })

  it('retries when Retry is pressed, and leaves out a failure that a part above the list has printed', () => {
    let retried = 0
    const failed = listOf([rewritten], [CHECKS.failed])
    for (const check of [CHECKS.failed, CHECKS.refused]) {
      const tree = treeOf(CommitList, props(listOf([rewritten], [check]), null, { onRetry: () => (retried += 1) }))
      const handlers = elementsOf(tree).map((element) => (element.props as { onRetry?: () => void }).onRetry)
      const [onRetry] = handlers.filter((handler) => handler !== undefined)
      onRetry()
    }
    expect(retried).toBe(2)
    const quiet = renderToStaticMarkup(<CommitList {...props(failed, null, { printFailure: false })} />)
    expect(quiet).not.toContain(escaped(failureText({ kind: 'network' }, true)))
    expect(quiet).not.toContain('>Retry</button>')
    expect(notesOf(quiet)).toEqual(['not checked, reordered'])
  })

  it('marks "not checked" as its own finding, so that it can be drawn unlike "unchanged"', () => {
    for (const state of states) {
      expect(lineOf(CHECKS[state]).includes('data-found="not-checked"'), state).toBe(state === 'failed' || state === 'refused')
    }
    expect(lineOf(found('identical'))).toContain('data-found="unchanged"')
  })

  it('gives a line that is not rewritten its plain note whatever check it carries', () => {
    const markup = draw(listOf(PAIRS, PAIRS.map(() => CHECKS.ready)))
    expect(notesOf(markup)).toEqual(['same commit', 'changed +1 -1, reworded, reordered', 'added', 'dropped'])
  })

  it('offers "check each commit" exactly when a line is not asked, and starts the checks when it is pressed', () => {
    for (const state of states) {
      const markup = draw(listOf([rewritten, PAIRS[2]], [CHECKS[state], NONE]))
      expect(markup.includes(`>${CHECK_EACH_COMMIT}</button>`), state).toBe(state === 'not-asked')
    }
    let asked = 0
    const tree = treeOf(CommitList, props(listOf([rewritten], [CHECKS['not-asked']]), null, { onCheckCommits: () => (asked += 1) }))
    const [control] = elementsOf(tree).filter((element) => element.props.className === 'check-commits')
    control.props.onClick?.({})
    expect(asked).toBe(1)
  })
})

describe('the line under the title', () => {
  it('says what the list holds and what a press on a line does, once, in every state of the list', () => {
    const states: readonly CommitsView[] = [{ state: 'pending' }, { state: 'loading' }, READY, listOf([])]
    for (const state of states) expect(occurrences(draw(state), `<p class="section-note">${COMMITS_MEAN}</p>`)).toBe(1)
  })
})

describe('the message of a commit', () => {
  const messageDiff: readonly MessageLine[] = [
    { op: 'removed', text: 'Old words' },
    { op: 'added', text: 'New words' },
    { op: 'context', text: '' },
    { op: 'context', text: 'longer text' },
    { op: 'added', text: HOSTILE },
  ]
  const reworded = pairedLine(commit('b', 'Old words\n\nlonger text'), commit('c', `New words\n\nlonger text\n${HOSTILE}`), {
    reworded: true,
    messageDiff,
  })
  const plain = pairedLine(commit('d', 'Subject\n\nfirst line\r\nsecond line\n'), commit('e', 'Subject\n\nfirst line\r\nsecond line\n'))
  const subjectOnly = pairedLine(commit('f', 'Only a subject\n'), commit('1', 'Only a subject\n'))
  const dropped: CommitPairing = { kind: 'dropped', old: commit('2', 'Dropped\n\nwhy it went') }
  const added: CommitPairing = { kind: 'added', new: commit('3', 'Added') }
  const pairs = [reworded, plain, subjectOnly, dropped, added]
  /// The lines of the message under a line, each as its class, its sign if it has one, and its text.
  function messageOf(row: string): string[][] {
    const lines = row.matchAll(/<div class="message-line (line-[a-z]+)">(?:<span class="line-sign">(.)<\/span>)?<span class="line-code">([^<]*)<\/span><\/div>/g)
    return [...lines].map(([, kind, sign, text]) => (sign === undefined ? [kind, text] : [kind, sign, text]))
  }

  it('shows the message of the focused commit and of no other, with no control of its own: pressing the line is what opens it', () => {
    const closed = draw(listOf(pairs))
    expect(closed).not.toContain('<tr class="commit-message">')
    for (const [index, pairing] of [reworded, plain].entries()) {
      const rows = bodyRows(draw(listOf(pairs), focusOn(pairing)))
      expect(rows.map((row) => occurrences(row, '<tr class="commit-message">'))).toEqual(index === 0 ? [1, 0, 0, 0, 0] : [0, 1, 0, 0, 0])
      // In a row of its own right under the line, as wide as the table; only the line's own row selects.
      expect(rows[index]).toContain('</tr><tr class="commit-message"><td colSpan="4"><div class="message-lines">')
      expect(occurrences(rows[index], 'data-commit')).toBe(1)
      // The line's own button is the only one: nothing else opens or folds the message.
      for (const row of rows) expect(occurrences(row, '<button')).toBe(occurrences(row, 'class="row-button"'))
    }
  })

  it("shows under a focused dropped line the body of the old commit's message, in full and without signs", () => {
    const rows = bodyRows(draw(listOf(pairs), focusOn(dropped)))
    expect(rows.map((row) => occurrences(row, '<tr class="commit-message">'))).toEqual([0, 0, 0, 1, 0])
    expect(messageOf(rows[3])).toEqual([['line-context', 'why it went']])
    expect(occurrences(rows[3], 'Dropped')).toBe(1)
  })

  it('adds nothing under a focused commit whose message is its subject alone', () => {
    expect(draw(listOf(pairs), focusOn(subjectOnly))).not.toContain('<tr class="commit-message">')
    expect(draw(listOf(pairs), focusOn(added))).not.toContain('<tr class="commit-message">')
  })

  it('prints the body of a commit that was not reworded in full, without signs, as text; the subject is on the line already and is not repeated', () => {
    const row = bodyRows(draw(listOf(pairs), focusOn(plain)))[1]
    expect(messageOf(row)).toEqual([
      ['line-context', 'first line'],
      ['line-context', 'second line'],
    ])
    expect(occurrences(row, 'Subject')).toBe(1)
  })

  it('prints the bodies of both messages of a reworded commit in full: every line in order, with its sign and in the colour of its kind, as text', () => {
    const row = bodyRows(draw(listOf(pairs), focusOn(reworded)))[0]
    expect(messageOf(row)).toEqual([
      ['line-context', ' ', 'longer text'],
      ['line-added', '+', HOSTILE_ESCAPED],
    ])
    expect(row).not.toContain('<img')
    // Each subject once: the new one as the line's subject, the old one after "was:".
    expect(occurrences(row, 'New words')).toBe(1)
    expect(occurrences(row, 'Old words')).toBe(1)
    const body = Array.from({ length: 30 }, (_, index): MessageLine => ({ op: 'context', text: `line ${index}` }))
    const long: readonly MessageLine[] = [
      { op: 'context', text: 'Subject' },
      { op: 'context', text: '' },
      ...body.slice(0, 12),
      { op: 'removed', text: 'was' },
      { op: 'added', text: 'is' },
      ...body.slice(12),
    ]
    const longLine = pairedLine(commit('b', 'Subject'), commit('c', 'Subject'), { reworded: true, messageDiff: long })
    expect(messageOf(bodyRows(draw(listOf([longLine]), focusOn(longLine)))[0]).map((line) => line[2])).toEqual(long.slice(2).map((line) => line.text))
  })

  it('draws a reworded commit whose bodies are the same without signs: only its subject changed, and the line says so', () => {
    const subjectChanged = pairedLine(commit('b', 'Old subject\n\nsame body'), commit('c', 'New subject\n\nsame body'), {
      reworded: true,
      messageDiff: [
        { op: 'removed', text: 'Old subject' },
        { op: 'added', text: 'New subject' },
        { op: 'context', text: '' },
        { op: 'context', text: 'same body' },
      ],
    })
    expect(messageOf(bodyRows(draw(listOf([subjectChanged]), focusOn(subjectChanged)))[0])).toEqual([['line-context', 'same body']])
  })
})
