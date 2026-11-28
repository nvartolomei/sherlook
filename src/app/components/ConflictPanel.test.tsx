import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ConflictItem, Delta, Region, Row } from '../../core/types.ts'
import {
  FOUR,
  PR,
  added,
  conflictItem,
  conflictRow,
  escaped,
  linesDelta,
  occurrences,
  oid,
  region,
  removed,
} from './comparison-test-support.ts'
import { ConflictLines, ConflictPanel } from './ConflictPanel.tsx'
import { FileRow } from './FileRow.tsx'
import { LONG_LINES } from './Hunks.tsx'
import type { Words } from './text.ts'
import {
  FOCUSED,
  WHOLE,
  bothChangesText,
  conflictLinesText,
  conflictPartTitle,
  conflictRowDelta,
  conflictRowSame,
  conflictTitle,
  deltaText,
  longLinesText,
  regionText,
  resolutionText,
} from './text.ts'

const PATHS = { base: 'base.ts', upstream: 'base.ts', old: 'old.ts', new: 'new.ts' }
const noop = (): void => {}

function drawPanel(item: ConflictItem, index = 0, words: Words = WHOLE): string {
  return renderToStaticMarkup(<ConflictPanel pr={PR} four={FOUR} paths={PATHS} item={item} index={index} words={words} />)
}

function drawLines(item: ConflictItem): string {
  return renderToStaticMarkup(<ConflictLines pr={PR} four={FOUR} paths={PATHS} item={item} words={WHOLE} />)
}

function drawRow(row: Row, words: Words = WHOLE): string {
  return renderToStaticMarkup(<FileRow pr={PR} four={FOUR} row={row} words={words} onLoadLarge={noop} control={null} />)
}

/// What a region must leave on the page: each of its lines, or the words that stand for it.
function regionMarks(side: Region): string[] {
  const words = regionText(side)
  if (words !== null) return [escaped(words)]
  return side.kind === 'lines' ? side.lines.map((line) => `<span class="line-code">${escaped(line.trimEnd())}</span>`) : []
}

const REGIONS: readonly Region[] = [
  region(5, 'one side\n', 'second line\n'),
  region(5),
  { kind: 'absent' },
  { kind: 'binary' },
  { kind: 'submodule', commit: oid('c') },
]
const RESOLUTIONS: readonly ConflictItem['resolution'][] = ['kept-v1', 'took-upstream', 'upstream-then-v1', 'v1-then-upstream', 'other']
const CHANGES: readonly Delta[] = [
  linesDelta([removed('base text\n', 5, { left: { at: 'b1', line: 5 } }), added('upstream text\n', 5, { right: { at: 'b2', line: 5 } })]),
  { kind: 'binary' },
  { kind: 'submodule', from: oid('a'), to: oid('b') },
]

describe('every conflict is an item on the page', () => {
  it("shows the old version's text, the target branch's change and the new version's text for every resolution and every kind of side; a panel missing one falsifies it", () => {
    let panels = 0
    for (const resolution of RESOLUTIONS) {
      for (const v1 of REGIONS) {
        for (const v2 of REGIONS) {
          for (const upstreamChange of CHANGES) {
            const item = conflictItem({ resolution, v1, v2, upstreamChange })
            const panel = drawPanel(item)
            expect(panel).toContain(escaped(conflictTitle(item, WHOLE)))
            expect(panel).toContain(`<p>${escaped(resolutionText(item, WHOLE))}</p>`)
            const markup = drawLines(item)
            expect(markup).toContain(escaped(conflictPartTitle('sides', WHOLE)))
            expect(markup).toContain(escaped(conflictPartTitle('upstream', WHOLE)))
            const v1Side = markup.slice(markup.indexOf('data-side="v1"'), markup.indexOf('data-side="v2"'))
            const v2Side = markup.slice(markup.indexOf('data-side="v2"'), markup.indexOf('data-part="upstream"'))
            const upstream = markup.slice(markup.indexOf('data-part="upstream"'))
            for (const mark of regionMarks(v1)) expect(v1Side).toContain(mark)
            for (const mark of regionMarks(v2)) expect(v2Side).toContain(mark)
            expect(v1Side).toContain('>old 2222222<')
            expect(v2Side).toContain('>new 4444444<')
            if (upstreamChange.kind === 'lines') {
              expect(upstream).toContain('<span class="line-code">base text</span>')
              expect(upstream).toContain('<span class="line-code">upstream text</span>')
            } else {
              expect(upstream).toContain(escaped(deltaText(upstreamChange, WHOLE)))
            }
            panels += 1
          }
        }
      }
    }
    expect(panels).toBe(RESOLUTIONS.length * REGIONS.length * REGIONS.length * CHANGES.length)
  })

  it('draws the lines of a conflict unasked only where the new version wrote lines of its own; every other panel is its title, its sentence and one control', () => {
    for (const resolution of RESOLUTIONS) {
      const item = conflictItem({ resolution })
      const markup = drawPanel(item)
      const open = resolution === 'other'
      expect(markup, resolution).toContain(`<button type="button" class="conflict-lines" aria-expanded="${open}">${escaped(conflictLinesText(open))}</button>`)
      expect(markup.includes(escaped(conflictPartTitle('sides', WHOLE))), resolution).toBe(open)
      expect(markup.includes('data-part="upstream"'), resolution).toBe(open)
      expect(markup.includes('hunk-line'), resolution).toBe(open)
    }
  })

  it("draws the panel and its sentence when the new version kept the old version's text and the row has no delta", () => {
    const item = conflictItem({ resolution: 'kept-v1', v2: region(5, 'v1 text\n') })
    const markup = drawRow(conflictRow('f', { kind: 'none' }, [item]))
    expect(occurrences(markup, 'class="conflict-panel"')).toBe(1)
    expect(markup).toContain(escaped(resolutionText(item, WHOLE)))
  })

  it('heads the diff of the file as a diff with tagged lines only when it has lines; an empty one says what is the same as what', () => {
    const item = conflictItem({ resolution: 'kept-v1', v2: region(5, 'v1 text\n') })
    const heading = escaped(conflictRowDelta(1))
    const same = drawRow(conflictRow('f', { kind: 'none' }, [item]))
    expect(same).not.toContain(heading)
    expect(same).not.toContain('Full diff')
    expect(same).not.toContain(deltaText({ kind: 'none' }, WHOLE))
    expect(same).toContain(`<p class="delta-note dim">${escaped(conflictRowSame(WHOLE))}</p>`)
    for (const delta of [{ kind: 'binary' }, { kind: 'submodule', from: null, to: oid('b') }] as const) {
      const markup = drawRow(conflictRow('f', delta, [conflictItem({ v2: { kind: 'binary' } })]))
      expect(markup).not.toContain('Full diff')
      expect(markup).not.toContain(escaped(conflictRowSame(WHOLE)))
      expect(markup).toContain(escaped(deltaText(delta, WHOLE)))
    }
    const lines = drawRow(conflictRow('f', linesDelta([added('v2 text\n', 5, { conflict: 0 })]), [conflictItem()]))
    expect(lines).toContain(`<h4 class="row-part-title">${heading}</h4>`)
    expect(lines).not.toContain(escaped(conflictRowSame(WHOLE)))
  })

  it('says of a new version without the file that it has no file, beside "no file", and nothing about lines', () => {
    const gone = conflictItem({ v2: { kind: 'absent' } })
    const markup = drawPanel(gone)
    const sentence = markup.slice(markup.indexOf('class="conflict-resolution"'), markup.indexOf('</p>'))
    expect(sentence).toContain('Resolved with no file')
    expect(sentence).not.toMatch(/lines/)
    expect(markup).toContain(escaped(regionText({ kind: 'absent' }) ?? 'missing'))
  })

  it('draws one panel per conflict, numbered as the lines of the row that carry it', () => {
    const items = [conflictItem(), conflictItem({ resolution: 'took-upstream' }), conflictItem({ resolution: 'kept-v1' })]
    const delta = linesDelta([removed('v1 text\n', 5, { conflict: 0 }), added('v2 text\n', 5, { conflict: 0 })], [added('x\n', 40, { conflict: 1 })])
    const markup = drawRow(conflictRow('f', delta, items))
    expect(occurrences(markup, 'class="conflict-panel"')).toBe(3)
    for (const number of [1, 2, 3]) expect(markup).toContain(`Conflict !${number}</span>`)
    expect(occurrences(markup, '<span class="line-conflict-mark">!1</span>')).toBe(2)
    expect(occurrences(markup, '<span class="line-conflict-mark">!2</span>')).toBe(1)
    expect(markup).not.toContain('<span class="line-conflict-mark">!3</span>')
    expect(markup).toContain(`<h4 class="row-part-title">${escaped(conflictRowDelta(3))}</h4>`)
    expect(drawRow(conflictRow('f', delta, [items[0]]))).toContain(escaped(conflictRowDelta(1)))
  })

  it('speaks of commits and their parents in a focus: the panel and the row then name no version, base or target branch', () => {
    const item = conflictItem()
    const panel = drawPanel(item, 0, FOCUSED)
    const row = drawRow(conflictRow('f', linesDelta([added('v2 text\n', 5, { conflict: 0 })]), [item]), FOCUSED)
    for (const markup of [panel, row]) {
      expect(markup).not.toMatch(/version|target branch|\b(old|new) base\b/)
      expect(markup).toContain(escaped(conflictTitle(item, FOCUSED)))
      expect(markup).toContain(escaped(resolutionText(item, FOCUSED)))
      expect(markup).toContain('>old parent 1111111<')
    }
    expect(row).toContain(escaped(conflictRowDelta(1)))
  })

  it('titles a file-scope conflict from what each side did', () => {
    const item = conflictItem({ scope: 'file', sides: { v1: 'deleted', upstream: 'modified' }, v1: { kind: 'absent' } } as Partial<ConflictItem>)
    expect(drawPanel(item)).toContain('deleted by the old version, modified by the target branch')
  })

  it('keeps what each version changed off the page until asked for', () => {
    const markup = drawPanel(conflictItem())
    expect(markup).not.toContain(escaped(conflictPartTitle('v1', WHOLE)))
    expect(markup).not.toContain(escaped(conflictPartTitle('v2', WHOLE)))
    expect(markup).toContain(`aria-expanded="false">${escaped(bothChangesText(false, WHOLE))}</button>`)
  })

  it(`folds the text before and after the rebase together when the two have more than ${LONG_LINES} lines together, and draws both otherwise: one column drawn beside one folded falsifies it`, () => {
    const lines = (count: number) => region(1, ...Array.from({ length: count }, (_, index) => `line ${index}\n`))
    const sides = (markup: string) => [
      markup.slice(markup.indexOf('data-side="v1"'), markup.indexOf('data-side="v2"')),
      markup.slice(markup.indexOf('data-side="v2"'), markup.indexOf('data-part="upstream"')),
    ]
    const long = drawLines(conflictItem({ v1: lines(1), v2: lines(LONG_LINES) }))
    for (const side of sides(long)) expect(side).not.toContain('hunk-line')
    expect(occurrences(long, longLinesText(false, LONG_LINES + 1))).toBe(1)
    const short = drawLines(conflictItem({ v1: lines(1), v2: lines(LONG_LINES - 1) }))
    for (const side of sides(short)) expect(side).toContain('hunk-line')
    expect(short).not.toContain('class="long-toggle"')
  })
})
