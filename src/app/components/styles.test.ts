import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/// The stylesheet without its comments.
const css = readFileSync(new URL('../../App.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

describe('the stylesheet', () => {
  it("measures nothing by the viewport's width, which counts a scrollbar that takes room: a file row sized so is wider than the page", () => {
    expect(css).not.toMatch(/\d(?:vw|svw|lvw|dvw|vi|vmin|vmax)\b/)
  })
})
