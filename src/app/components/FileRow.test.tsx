import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Delta, DiffLine, NotComparedReason, Row, RowLabel } from '../../core/types.ts'
import {
  FOUR,
  HOSTILE,
  HOSTILE_ESCAPED,
  PR,
  added,
  changedRow,
  conflictItem,
  conflictRow,
  context,
  escaped,
  identicalRow,
  linesDelta,
  notComparedRow,
  occurrences,
  oid,
  random,
  region,
  removed,
  rowOf,
} from './comparison-test-support.ts'
import type { FullRowView } from '../types.ts'
import { FileRow, UnloadedRow } from './FileRow.tsx'
import type { RowOpening } from './FileRow.tsx'
import { GAP } from './format.ts'
import { Hunks, LONG_LINES } from './Hunks.tsx'
import { CLOSED } from './rows.ts'
import type { Opened } from './rows.ts'
import {
  LOAD_ANYWAY,
  NOT_LOADED,
  NO_FINAL_NEWLINE,
  WHOLE,
  deltaText,
  endingText,
  fallbackTitle,
  gapText,
  labelText,
  SHOW_ALL,
  SHOW_MORE,
  endLinesText,
  longLinesText,
  newBaseLine,
  notComparedText,
  statusText,
} from './text.ts'

const noop = (): void => {}

function drawRow(row: Row, four = FOUR): string {
  return renderToStaticMarkup(<FileRow pr={PR} four={four} row={row} words={WHOLE} onLoadLarge={noop} control={null} />)
}

function drawDelta(delta: Delta, four = FOUR): string {
  return renderToStaticMarkup(
    <Hunks pr={PR} four={four} paths={{ base: 'base.ts', upstream: 'moved.ts', old: 'old.ts', new: 'new.ts' }} delta={delta} words={WHOLE} />,
  )
}

/// The drawn lines of a markup: the classes of each line and the text of its cells, in order.
function drawnLines(markup: string): { classes: string; cells: string[] }[] {
  return markup
    .split('<div class="hunk-line ')
    .slice(1)
    .map((part) => ({
      classes: part.slice(0, part.indexOf('"')),
      cells: [...part.slice(0, part.indexOf('</div>')).matchAll(/<span class="([a-z-]+)"[^>]*>([^<]*)<\/span>/g)].map(
        (match) => `${match[1]}=${match[2]}`,
      ),
    }))
}

describe('a row prints what its status states', () => {
  it('tags every status but "changed" with its own word, after the path; a row tagged otherwise falsifies it', () => {
    for (const status of ['identical', 'conflict', 'not-compared'] as const) {
      const markup = drawRow(rowOf(status, 'a/file.ts'))
      expect(markup).toContain(`data-status="${status}"`)
      expect(markup).toContain(`<span class="status-tag status-${status}">${statusText(status)}</span>`)
      expect(occurrences(markup, 'class="status-tag')).toBe(1)
      expect(markup.indexOf('class="file-path"')).toBeLessThan(markup.indexOf('class="status-tag'))
    }
    const changed = drawRow(rowOf('changed', 'a/file.ts'))
    expect(changed).toContain('data-status="changed"')
    expect(changed).not.toContain('status-tag')
  })

  it('prints the line counts of a changed row, once, and of nothing else', () => {
    const delta = linesDelta([removed('a\n', 1), added('b\n', 1), added('c\n', 2, { origin: 'upstream' })])
    const markup = drawRow(changedRow('f', delta))
    const head = markup.slice(markup.indexOf('class="file-row-head"'), markup.indexOf('</header>'))
    expect(head).toContain('<span class="file-stat file-stat-add">+2</span>')
    expect(head).toContain('<span class="file-stat file-stat-del">-1</span>')
    expect(occurrences(markup, 'class="line-counts"')).toBe(1)
    expect(drawRow(changedRow('f', { kind: 'none' }))).not.toContain('line-counts')
    expect(drawRow(identicalRow('f'))).not.toContain('line-counts')
  })

  it('tags a changed file added or removed whole as "created" or "deleted", and does not repeat it as a label', () => {
    const delta = linesDelta([added('a\n', 1)])
    for (const kind of ['added', 'removed'] as const) {
      const markup = drawRow(changedRow('f', delta, [{ kind }, { kind: 'mode', from: 0o100644, to: 0o100755 }]))
      expect(markup, kind).toContain(`<span class="status-tag status-changed">${kind === 'added' ? 'created' : 'deleted'}</span>`)
      expect(markup.indexOf('class="line-counts"'), kind).toBeLessThan(markup.indexOf('class="status-tag'))
      expect(markup, kind).not.toContain(`<span class="row-label">${escaped(labelText({ kind }, WHOLE))}</span>`)
      expect(markup, kind).toContain(`<span class="row-label">${escaped(labelText({ kind: 'mode', from: 0o100644, to: 0o100755 }, WHOLE))}</span>`)
    }
    // A conflict is the row's news: an added file there keeps its status and its label.
    const markup = drawRow({ ...conflictRow('f', delta, [conflictItem()]), labels: [{ kind: 'added' }] })
    expect(markup).toContain(`<span class="status-tag status-conflict">${statusText('conflict')}</span>`)
    expect(markup).toContain(`<span class="row-label">${escaped(labelText({ kind: 'added' }, WHOLE))}</span>`)
  })

  it('prints every other label of a row, and "same content" beside them when the labels carry the change', () => {
    const labels: RowLabel[] = [
      { kind: 'mode', from: 0o100644, to: 0o100755 },
      { kind: 'file-kind', from: 'file', to: 'symlink' },
      { kind: 'renamed', from: 'was.ts' },
      { kind: 'moved', base: 'base.ts', old: 'old.ts', new: 'new.ts' },
      { kind: 'coarse' },
    ]
    const markup = drawRow(changedRow('f', { kind: 'none' }, labels))
    for (const label of labels) expect(markup).toContain(`<span class="row-label">${escaped(labelText(label, WHOLE))}</span>`)
    expect(markup).toContain(deltaText({ kind: 'none' }, WHOLE))
  })

  it('prints a binary delta and a submodule delta in words, with the two commit ids and no line numbers', () => {
    const submodule: Delta = { kind: 'submodule', from: oid('a'), to: oid('b') }
    const markup = drawRow(changedRow('vendor/lib', submodule))
    expect(markup).toContain(escaped(deltaText(submodule, WHOLE)))
    expect(markup).toContain(oid('a'))
    expect(markup).toContain(oid('b'))
    expect(markup).not.toContain('line-num')
    expect(drawRow(changedRow('logo.png', { kind: 'binary' }))).toContain(deltaText({ kind: 'binary' }, WHOLE))
  })

  it('prints each reason a row is not compared, and offers "load anyway" only for a size', () => {
    const reasons: NotComparedReason[] = [
      { kind: 'too-large', blobs: [{ at: 'h1', oid: oid('a'), size: 1_200_000 }], limit: 1_000_000 },
      { kind: 'content-unknown', blobs: [{ at: 'h1', oid: oid('a'), why: 'mismatch' }] },
      { kind: 'content-unknown', blobs: [{ at: 'b2', oid: oid('a'), why: 'failed' }] },
      { kind: 'content-unknown', blobs: [{ at: 'b2', oid: oid('a'), why: 'missing' }] },
      { kind: 'binary-both-changed' },
    ]
    for (const reason of reasons) {
      const markup = drawRow(notComparedRow('f', reason))
      expect(markup).toContain(escaped(notComparedText(reason, WHOLE)))
      expect(markup).toContain(statusText('not-compared'))
      expect(markup.includes(LOAD_ANYWAY)).toBe(reason.kind === 'too-large')
      expect(markup).not.toContain('class="hunks"')
    }
  })

  it('draws each fallback under its own heading', () => {
    const b2 = linesDelta([context('same\n', 1, 1, 'b2'), added('from b2\n', 2)])
    const h1 = linesDelta([removed('from h1\n', 1), added('to h2\n', 1)])
    const markup = drawRow(
      notComparedRow('f', { kind: 'binary-both-changed' }, [
        { from: 'b2', delta: b2 },
        { from: 'h1', delta: h1 },
      ]),
    )
    expect(markup).toContain(escaped(fallbackTitle('b2', WHOLE)))
    expect(markup).toContain(escaped(fallbackTitle('h1', WHOLE)))
    expect(markup.indexOf('from b2')).toBeGreaterThan(markup.indexOf(escaped(fallbackTitle('b2', WHOLE))))
    expect(markup.indexOf('from h1')).toBeGreaterThan(markup.indexOf(escaped(fallbackTitle('h1', WHOLE))))
  })

  it('draws a row without a result as its path and a word, never as an empty diff', () => {
    const planned = { key: 'k', path: 'a/file.ts', paths: { base: 'a/file.ts', upstream: 'a/file.ts', old: 'a/file.ts', new: 'a/file.ts' } }
    const loading = renderToStaticMarkup(<UnloadedRow planned={planned} state="loading" control={null} />)
    const failed = renderToStaticMarkup(<UnloadedRow planned={planned} state="failed" control={null} />)
    expect(loading).toContain('>loading<')
    expect(failed).toContain('>not loaded<')
    for (const markup of [loading, failed]) {
      expect(markup).toContain('a/file.ts')
      expect(markup).not.toContain('hunks')
      expect(markup).not.toContain(statusText('identical'))
    }
  })
})

describe('text from GitHub is text on the page', () => {
  it('escapes a hostile path, label and line; an <img element in the markup falsifies it', () => {
    const delta = linesDelta([context(`${HOSTILE}\n`, 1, 1), removed(`${HOSTILE}\n`, 2), added(`${HOSTILE}</span>\n`, 2)])
    const item = conflictItem({ v1: region(1, `${HOSTILE}\n`), v2: region(1, `${HOSTILE}\n`) })
    const rows = [
      changedRow(HOSTILE, delta, [{ kind: 'renamed', from: HOSTILE }]),
      conflictRow(HOSTILE, delta, [item]),
      notComparedRow(HOSTILE, { kind: 'binary-both-changed' }, [{ from: 'b2', delta }]),
      identicalRow(HOSTILE),
    ]
    for (const row of rows) {
      const markup = drawRow(row)
      expect(markup).not.toContain('<img')
      expect(markup).toContain(HOSTILE_ESCAPED)
    }
  })

  it('draws lines that begin like diff headers by their op alone; a line classed by its text falsifies it', () => {
    const next = random(7)
    const starts = ['--- ', '+++ ', '@@ ', 'diff --git ', '+', '-', ' ', '\\ No newline', 'index ']
    const lines: DiffLine[] = []
    for (let index = 1; index <= 200; index += 1) {
      const text = `${starts[Math.floor(next() * starts.length)]}a/file ${index}\n`
      const pick = next()
      lines.push(pick < 0.34 ? context(text, index, index) : pick < 0.67 ? removed(text, index) : added(text, index))
    }
    const drawn = drawnLines(drawDelta(linesDelta(lines)))
    expect(drawn).toHaveLength(lines.length)
    drawn.forEach((line, index) => {
      expect(line.classes).toBe(`line-${lines[index].op}`)
      expect(line.cells.at(-1)).toBe(`line-code=${escaped(lines[index].text.slice(0, -1))}`)
    })
  })
})

describe('line numbers are the lines of real files', () => {
  it('prints each number from its LineRef; a number that is a position in the list falsifies it', () => {
    const next = random(11)
    for (let round = 0; round < 50; round += 1) {
      const lines: DiffLine[] = []
      let left = 1 + Math.floor(next() * 5000)
      let right = 1 + Math.floor(next() * 5000)
      for (let index = 0; index < 30; index += 1) {
        left += 1 + Math.floor(next() * 3)
        right += 1 + Math.floor(next() * 3)
        const pick = next()
        const leftAt = next() < 0.3 ? 'b2' : 'h1'
        if (pick < 0.4) lines.push(context('x\n', left, right, leftAt))
        else if (pick < 0.7) lines.push(removed('x\n', left, { left: { at: leftAt, line: left } }))
        else lines.push(added('x\n', right))
      }
      const numbers = drawnLines(drawDelta(linesDelta(lines))).map((line) =>
        line.cells.filter((cell) => cell.startsWith('line-num=')).map((cell) => cell.slice('line-num='.length)),
      )
      const expected = lines.map((line) => [
        line.op === 'added' ? '' : String(line.left.line),
        line.op === 'removed' ? '' : String(line.right.line),
      ])
      expect(numbers).toEqual(expected)
    }
  })

  it('marks a left number counted in the new base, and only that one, under a heading that names the old head', () => {
    const delta = linesDelta([context('a\n', 3, 3), removed('b\n', 9, { left: { at: 'b2', line: 9 } }), added('c\n', 4)])
    const markup = drawDelta(delta)
    const marks = drawnLines(markup).map((line) => line.cells.filter((cell) => cell.startsWith('line-num-mark=')))
    expect(marks).toEqual([['line-num-mark='], ['line-num-mark=new base'], ['line-num-mark=']])
    expect(markup).toContain(`title="${escaped(newBaseLine(WHOLE))}"`)
    expect(markup).toContain('>old 2222222<')
    expect(markup).toContain('>new 4444444<')
    expect(markup).toContain('/blob/' + FOUR.h1 + '/old.ts')
    expect(markup).toContain('/blob/' + FOUR.h2 + '/new.ts')
  })

  it('names the new base over a left column counted wholly in it, with no line marked, and links it to the file where the target branch has it', () => {
    const delta = linesDelta([context('a\n', 3, 3, 'b2'), removed('b\n', 4, { left: { at: 'b2', line: 4 } })])
    const markup = drawDelta(delta)
    expect(markup).toContain('>new base 3333333<')
    expect(markup).toContain('/blob/' + FOUR.b2 + '/moved.ts')
    expect(markup).not.toContain('/base.ts')
    expect(markup).not.toContain('>old ')
    expect(markup).not.toContain('line-num-mark')
  })

  it('names the new base and marks no line when the old head is the new base', () => {
    const same = { ...FOUR, h1: FOUR.b2 }
    const delta = linesDelta([context('a\n', 3, 3), removed('b\n', 9, { left: { at: 'b2', line: 9 } }), added('c\n', 4)])
    const markup = drawDelta(delta, same)
    expect(markup).toContain('>new base 3333333<')
    expect(markup).not.toContain('>old ')
    expect(markup).not.toContain('line-num-mark')
  })

  it("names the old base and the new base over the target branch's change in a conflict", () => {
    const markup = drawDelta(conflictItem().upstreamChange)
    expect(markup).toContain('>old base 1111111<')
    expect(markup).toContain('>new base 3333333<')
    expect(markup).not.toContain('line-num-mark')
  })
})

describe('the endings, origin and length of lines', () => {
  it('draws a line without its terminator and marks an ending only where it is the difference', () => {
    const delta = linesDelta([
      context('same\r\n', 1, 1),
      removed('text\n', 2, { endingOnly: true }),
      added('text\r\n', 2, { endingOnly: true }),
      removed('last\n', 3, { endingOnly: true }),
      added('last', 3, { endingOnly: true }),
    ])
    const endings = drawnLines(drawDelta(delta)).map((line) => line.cells.slice(-2).join(' '))
    expect(endings).toEqual([
      'line-sign=  line-code=same',
      `line-code=text line-ending=${endingText('lf')}`,
      `line-code=text line-ending=${endingText('crlf')}`,
      `line-code=last line-ending=${endingText('lf')}`,
      `line-code=last line-ending=${endingText('none')}`,
    ])
  })

  it('marks a last line that has no terminator', () => {
    const delta = linesDelta([context('a\n', 1, 1), removed('end', 2), added('end of file', 2)])
    const markup = drawDelta(delta)
    expect(occurrences(markup, `<span class="line-ending">${NO_FINAL_NEWLINE}</span>`)).toBe(2)
  })

  it("draws an added line of upstream's dimmer than a new one", () => {
    const delta = linesDelta([added('new\n', 1), added('theirs\n', 2, { origin: 'upstream', conflict: 0 })])
    const drawn = drawnLines(drawDelta(delta))
    expect(drawn.map((line) => line.classes)).toEqual(['line-added', 'line-added line-upstream line-conflict'])
    expect(drawn[1].cells).toContain('line-conflict-mark=!1')
  })

  it(`collapses a delta of more than ${LONG_LINES} lines until it is opened, and draws one of exactly ${LONG_LINES}`, () => {
    const many = (count: number) => linesDelta(Array.from({ length: count }, (_, index) => added('x\n', index + 1)))
    const long = drawDelta(many(LONG_LINES + 1))
    expect(drawnLines(long)).toHaveLength(0)
    expect(long).toContain(longLinesText(false, LONG_LINES + 1))
    expect(long).toContain('aria-expanded="false"')
    const short = drawDelta(many(LONG_LINES))
    expect(drawnLines(short)).toHaveLength(LONG_LINES)
    expect(short).not.toContain('<button')
  })
})

describe('the lines a diff leaves out', () => {
  // Eighty lines, changed at 15 and 45. Lines 20 to 30 are numbered on the
  // left in the new base, at 520 to 530: only the row in full says so.
  const FILE: DiffLine[] = Array.from({ length: 80 }, (_, index) => index + 1).flatMap((line): DiffLine[] =>
    line === 15 || line === 45
      ? [removed(`old ${line}\n`, line), added(`new ${line}\n`, line)]
      : [line >= 20 && line <= 30 ? context(`line ${line}\n`, line + 500, line, 'b2') : context(`line ${line}\n`, line, line)],
  )
  const number = (line: DiffLine) => (line.op === 'removed' ? line.left.line : line.right.line)
  const near = (at: number) => FILE.filter((line) => Math.abs(number(line) - at) <= 3)
  const DELTA = { ...linesDelta(near(15), near(45)), rightEnd: 80 }
  const ROW = changedRow('f.ts', DELTA)
  const FULL: FullRowView = { state: 'ready', row: changedRow('f.ts', linesDelta(FILE)) }
  const OPENED: Opened = { above: 11, below: 0, gaps: [1] }

  function drawOpen(open: Opened, full: FullRowView | undefined): string {
    const opening: RowOpening = { parts: { delta: open }, full, onOpen: noop, onRetry: noop }
    return renderToStaticMarkup(<FileRow pr={PR} four={FOUR} row={ROW} words={WHOLE} onLoadLarge={noop} control={null} opening={opening} />)
  }
  /// Each place that opens lines, as its text reads with the elements in it taken out.
  const controls = (markup: string) =>
    [...markup.matchAll(/<(?:button|div)[^>]*class="hunk-gap (?:fold-open|fold-end)"[^>]*>(.*?)<\/(?:button|div)>(?=<div class="hunk"|<\/div><\/div>|$)/g)].map((match) =>
      match[1].replace(/<[^>]*>/g, ''),
    )
  const above = `${endLinesText('above', 11)} · ${SHOW_ALL}`
  const below = (left: number) => `${endLinesText('below', left)} · ${SHOW_MORE} · ${SHOW_ALL}`

  it('says how many lines each place leaves out, before the row in full is there, and keeps a plain mark where nothing opens', () => {
    expect(controls(drawOpen(CLOSED, undefined))).toEqual([above, gapText(23), below(32)])
    expect(controls(drawOpen(CLOSED, FULL))).toEqual([above, gapText(23), below(32)])
    const plain = drawDelta(DELTA)
    expect(plain).toContain(`<div class="hunk-gap">${GAP}</div>`)
    expect(plain).not.toContain('<button')
  })

  it('spins in the controls pressed while the row in full loads, says in their place that it failed, then draws its lines with its numbers', () => {
    const loading = drawOpen(OPENED, { state: 'loading' })
    expect(occurrences(loading, 'aria-busy="true"')).toBe(2)
    expect(occurrences(loading, 'class="spinner"')).toBe(2)
    expect(controls(loading)).toEqual([above, gapText(23), below(32)])
    expect(drawnLines(loading)).toHaveLength(DELTA.hunks[0].lines.length + DELTA.hunks[1].lines.length)
    const failed = drawOpen(OPENED, { state: 'failed', failure: { kind: 'network' }, retryAt: null })
    expect(occurrences(failed, NOT_LOADED)).toBe(2)
    expect(controls(failed)).toEqual([below(32)])
    const ready = drawOpen(OPENED, FULL)
    expect(controls(ready)).toEqual([below(32)])
    const lines = drawnLines(ready)
    expect(lines).toHaveLength(FILE.length - 32)
    expect(lines.map((line) => line.cells.find((cell) => cell.startsWith('line-code='))).slice(0, 3)).toEqual(['line-code=line 1', 'line-code=line 2', 'line-code=line 3'])
    expect(lines.filter((line) => line.cells.includes('line-num=525'))).toHaveLength(1)
  })
})
