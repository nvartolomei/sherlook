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
import type { Words } from './text.ts'
import {
  FOCUSED,
  WHOLE,
  conflictLinesText,
  conflictPartTitle,
  conflictRowDelta,
  conflictRowSame,
  conflictTitle,
  deltaText,
  resolutionText,
} from './text.ts'

const PATHS = { base: 'base.ts', upstream: 'base.ts', old: 'old.ts', new: 'new.ts' }
const noop = (): void => {}

function drawPanel(item: ConflictItem, index = 0, words: Words = WHOLE): string {
  return renderToStaticMarkup(<ConflictPanel pr={PR} four={FOUR} paths={PATHS} item={item} index={index} words={words} />)
}

function drawLines(item: ConflictItem, words: Words = WHOLE): string {
  return renderToStaticMarkup(<ConflictLines pr={PR} four={FOUR} paths={PATHS} item={item} words={words} />)
}

function drawRow(row: Row, words: Words = WHOLE): string {
  return renderToStaticMarkup(<FileRow pr={PR} four={FOUR} row={row} words={words} onLoadLarge={noop} control={null} />)
}

const REGIONS: readonly Region[] = [
  region(5, 'one side\n', 'second line\n'),
  region(5),
  { kind: 'absent' },
  { kind: 'binary' },
  { kind: 'submodule', commit: oid('c') },
]
const RESOLUTIONS: readonly ConflictItem['resolution'][] = ['kept-v1', 'took-upstream', 'upstream-then-v1', 'v1-then-upstream', 'other']
const CHANGES: readonly Delta[] = [{ kind: 'binary' }, { kind: 'submodule', from: oid('a'), to: oid('b') }]
const PARTS = ['upstream', 'v1', 'v2'] as const

/// Each part of a panel's lines, from its own mark to the next one's.
function partsOf(markup: string): string[] {
  const starts = PARTS.map((part) => markup.indexOf(`data-part="${part}"`))
  return starts.map((start, index) => markup.slice(start, starts[index + 1]))
}

describe('every conflict is an item on the page', () => {
  it("shows the target branch's change first, then the old push's diff and the new push's, each in its own commits, for every resolution and every kind of side and change; a part missing or out of order falsifies it", () => {
    for (const resolution of RESOLUTIONS) {
      for (const v2 of REGIONS) {
        const item = conflictItem({ resolution, v2 })
        const panel = drawPanel(item)
        expect(panel).toContain(escaped(conflictTitle(item, WHOLE)))
        expect(panel).toContain(`<p>${escaped(resolutionText(item, WHOLE))}</p>`)
        const markup = drawLines(item)
        const starts = PARTS.map((part) => markup.indexOf(`data-part="${part}"`))
        expect(starts[0]).toBeGreaterThan(-1)
        expect(starts).toEqual([...starts].sort((a, b) => a - b))
        for (const part of PARTS) expect(markup).toContain(escaped(conflictPartTitle(part, WHOLE)))
        const [upstream, v1Part, v2Part] = partsOf(markup)
        const line = (text: string) => `<span class="line-code">${text}</span>`
        for (const text of ['base text', 'upstream text']) expect(upstream).toContain(line(text))
        for (const text of ['base text', 'v1 text']) expect(v1Part).toContain(line(text))
        for (const text of ['upstream text', 'v2 text']) expect(v2Part).toContain(line(text))
        expect(v1Part).toContain('>old 2222222<')
        expect(v2Part).toContain('>new 4444444<')
      }
    }
    for (const change of CHANGES) {
      const markup = drawLines(conflictItem({ upstreamChange: change, v1Change: change, v2Change: change }))
      for (const part of partsOf(markup)) expect(part).toContain(escaped(deltaText(change, WHOLE)))
    }
  })


  it("folds the lines of every conflict until asked for, whatever the resolution: the file's diff shows the result, and each panel is its title, its sentence and one control", () => {
    for (const resolution of RESOLUTIONS) {
      const markup = drawPanel(conflictItem({ resolution }))
      expect(markup, resolution).toContain(`<button type="button" class="conflict-lines" aria-expanded="false">${escaped(conflictLinesText(false))}</button>`)
      for (const part of PARTS) expect(markup.includes(`data-part="${part}"`), resolution).toBe(false)
      expect(markup.includes('hunk-line'), resolution).toBe(false)
    }
  })

  it("heads the diff of the file as a diff with tagged lines only when it has lines; an empty one, where the new version kept the old version's text, says what is the same as what and still draws the panel", () => {
    const item = conflictItem({ resolution: 'kept-v1', v2: region(5, 'v1 text\n') })
    const heading = escaped(conflictRowDelta(1))
    const same = drawRow(conflictRow('f', { kind: 'none' }, [item]))
    expect(occurrences(same, 'class="conflict-panel"')).toBe(1)
    expect(same).toContain(escaped(resolutionText(item, WHOLE)))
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
    const panel = drawPanel(item, 0, FOCUSED) + drawLines(item, FOCUSED)
    const row = drawRow(conflictRow('f', linesDelta([added('v2 text\n', 5, { conflict: 0 })]), [item]), FOCUSED)
    for (const markup of [panel, row]) {
      expect(markup).not.toMatch(/version|target branch|\b(old|new) base\b/)
      expect(markup).toContain(escaped(conflictTitle(item, FOCUSED)))
      expect(markup).toContain(escaped(resolutionText(item, FOCUSED)))
    }
    expect(panel).toContain('>old parent 1111111<')
    expect(row).toContain(escaped(conflictRowDelta(1)))
  })
})
