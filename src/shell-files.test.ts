import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
const CSS = read('./App.css')

const SHELL = [
  './App.tsx',
  './main.tsx',
  './app/components/EntryForm.tsx',
  './app/components/RecentList.tsx',
  './app/components/PushesSection.tsx',
  './app/components/entry.ts',
]

describe('the files of the page shell', () => {
  it('loads nothing from another origin: every src and href of index.html is a path of this site, and App.css loads nothing at all', () => {
    const html = read('../index.html')
    const targets = [...html.matchAll(/\b(?:src|href|action|content)\s*=\s*["']?([^"'\s>]+)/g)].map((match) => match[1])
    expect(targets).toContain('/src/main.tsx')
    for (const target of targets) expect(target).not.toMatch(/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i)
    expect(html).not.toMatch(/<(?:link|iframe|img|object|embed|style)\b/i)
    expect(html.match(/<script\b/gi)).toHaveLength(1)
    expect(CSS).not.toMatch(/@import/i)
    expect(CSS).not.toMatch(/url\s*\(/i)
    expect(CSS).not.toMatch(/https?:|\/\//i)
  })

  it("measures nothing by the viewport's width, which counts a scrollbar that takes room: a file row sized so is wider than the page", () => {
    expect(CSS.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/\d(?:vw|svw|lvw|dvw|vi|vmin|vmax)\b/)
  })

  it('no shell file writes markup from a string or reads the old patch-text modules', () => {
    for (const path of SHELL) {
      const source = read(path)
      expect(source, path).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|document\.write/)
      expect(source, path).not.toMatch(/from\s+['"][^'"]*(?:interdiff|timeline)[^'"]*['"]/)
    }
  })
})
