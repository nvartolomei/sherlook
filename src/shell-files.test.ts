import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

const SHELL = [
  './App.tsx',
  './main.tsx',
  './app/components/EntryForm.tsx',
  './app/components/RecentList.tsx',
  './app/components/HistoryTable.tsx',
  './app/components/entry.ts',
]

describe('the files of the page shell', () => {
  it('index.html loads nothing from another origin: every src and href is a path of this site', () => {
    const html = read('../index.html')
    const targets = [...html.matchAll(/\b(?:src|href|action|content)\s*=\s*["']?([^"'\s>]+)/g)].map((match) => match[1])
    expect(targets).toContain('/src/main.tsx')
    for (const target of targets) expect(target).not.toMatch(/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i)
    expect(html).not.toMatch(/<(?:link|iframe|img|object|embed|style)\b/i)
    expect(html.match(/<script\b/gi)).toHaveLength(1)
  })

  it('App.css loads nothing at all: no import, no url()', () => {
    const css = read('./App.css')
    expect(css).not.toMatch(/@import/i)
    expect(css).not.toMatch(/url\s*\(/i)
    expect(css).not.toMatch(/https?:|\/\//i)
  })

  it('no shell file writes markup from a string or reads the old patch-text modules', () => {
    for (const path of SHELL) {
      const source = read(path)
      expect(source, path).not.toMatch(/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|document\.write/)
      expect(source, path).not.toMatch(/from\s+['"][^'"]*(?:interdiff|timeline)[^'"]*['"]/)
    }
  })

  it('no shell component copies state in an effect: none uses an effect at all', () => {
    for (const path of SHELL) expect(read(path), path).not.toMatch(/\buse(?:Layout|Insertion)?Effect\b/)
  })

  it('the only links that leave the page go to github.com, the logo credit and the licence', () => {
    const hosts = new Set<string>()
    for (const path of SHELL) {
      for (const match of read(path).matchAll(/https?:\/\/([^/"'`\s]+)/g)) hosts.add(match[1])
    }
    expect([...hosts].sort()).toEqual(['creativecommons.org', 'github.com', 'twitter.com'])
  })
})
