import { describe, expect, it } from 'vitest'
import type { CommitRole, CommitSha } from '../../core/types.ts'
import type { RepoRef } from '../../github/types.ts'
import {
  FOCUSED,
  WHOLE,
  commitUrl,
  fileUrl,
  formatBytes,
  formatClock,
  formatTime,
  isoTime,
  octalMode,
  ownDiff,
  pullFileUrl,
  pullUrl,
  roleLabel,
  splitEnding,
} from './format.ts'

const sha = (digit: string): CommitSha => digit.repeat(40) as CommitSha
const repo: RepoRef = { owner: 'example', name: 'repo' }
const ROLES: readonly CommitRole[] = ['b1', 'h1', 'b2', 'h2']

/// A small seeded generator (mulberry32), so a failure can be replayed.
function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const HOSTILE = [
  '<img src=x onerror=alert(1)>',
  'javascript:alert(1)',
  '//evil.example/x',
  'https://evil.example',
  '..',
  '.',
  '',
  'a/../b',
  'a//b',
  '/a',
  'a/',
  'a b#c?d=e&f',
  '%2e%2e',
  'é/日本/‮',
  '\ud800',
  'x\\y',
  'a\nb',
  '@evil.example',
  'name[bot]',
]

describe('modes and sizes', () => {
  it('writes every git mode as six octal digits that read back to the same number', () => {
    for (const mode of [0o100644, 0o100755, 0o120000, 0o160000, 0o040000]) {
      const text = octalMode(mode)
      expect(text).toMatch(/^[0-7]{6}$/)
      expect(Number.parseInt(text, 8)).toBe(mode)
    }
    expect(octalMode(0o100644)).toBe('100644')
    expect(octalMode(0o040000)).toBe('040000')
  })

  it('writes a byte count exactly: removing the commas gives the number back, so two sizes print alike only if equal', () => {
    const next = random(1)
    for (let i = 0; i < 500; i++) {
      const bytes = Math.floor(next() * 10 ** Math.floor(next() * 12))
      const text = formatBytes(bytes)
      expect(text).toMatch(/^\d{1,3}(,\d{3})* bytes?$/)
      expect(Number(text.replace(/,| bytes?/g, ''))).toBe(bytes)
    }
    expect(formatBytes(1)).toBe('1 byte')
    expect(formatBytes(1048576)).toBe('1,048,576 bytes')
    expect(formatBytes(Number.NaN)).toBe('unknown size')
    expect(formatBytes(-1)).toBe('unknown size')
  })
})

describe('roles and lines', () => {
  it("labels the commits of a side's own diff as that side's: its base at b1, h1 and b2, its head at h2; the other side's name falsifies it", () => {
    expect(ROLES.map((role) => roleLabel(role, ownDiff(WHOLE, 'old')))).toEqual(['old base', 'old base', 'old base', 'old'])
    expect(ROLES.map((role) => roleLabel(role, ownDiff(WHOLE, 'new')))).toEqual(['new base', 'new base', 'new base', 'new'])
    expect(ROLES.map((role) => roleLabel(role, ownDiff(FOCUSED, 'old')))).toEqual(['old parent', 'old parent', 'old parent', 'old'])
  })

  it('cuts a line into body and ending so that joining them gives the line back; a lone CR stays in the body', () => {
    const endings = { crlf: '\r\n', lf: '\n', none: '' }
    for (const line of ['', 'a', 'a\n', 'a\r\n', '\n', '\r\n', 'a\r', 'a\n\r', 'a\r\r\n', ' \t\n']) {
      const { body, ending } = splitEnding(line)
      expect(body + endings[ending]).toBe(line)
      expect(body.endsWith('\n')).toBe(false)
    }
    expect(splitEnding('a\r')).toEqual({ body: 'a\r', ending: 'none' })
    expect(splitEnding('a\r\n')).toEqual({ body: 'a', ending: 'crlf' })
  })
})

describe('times', () => {
  const at = Date.UTC(2026, 2, 9, 14, 5, 9)

  it('prints a moment in the zone asked for, the same in every locale', () => {
    expect(formatTime(at, 'UTC')).toBe('2026-03-09 14:05')
    expect(formatClock(at, 'UTC')).toBe('14:05:09')
    expect(formatTime(at, 'Asia/Tokyo')).toBe('2026-03-09 23:05')
    expect(formatTime(at, 'America/Los_Angeles')).toBe('2026-03-09 07:05')
    expect(formatTime(Date.UTC(2026, 0, 1, 0, 0, 0), 'UTC')).toBe('2026-01-01 00:00')
    expect(isoTime(at)).toBe('2026-03-09T14:05:09.000Z')
  })

  it('agrees with the ISO form in UTC for any moment', () => {
    const next = random(2)
    for (let i = 0; i < 300; i++) {
      const moment = Math.floor(next() * 4e12)
      const iso = new Date(moment).toISOString()
      expect(formatTime(moment, 'UTC')).toBe(`${iso.slice(0, 10)} ${iso.slice(11, 16)}`)
      expect(formatClock(moment, 'UTC')).toBe(iso.slice(11, 19))
    }
  })

  it('never throws: a number that is not a time, or an unknown zone, reads "time unknown"', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -Infinity, 9e15, -9e15]) {
      expect(formatTime(bad, 'UTC')).toBe('time unknown')
      expect(formatClock(bad)).toBe('time unknown')
      expect(isoTime(bad)).toBeNull()
    }
    expect(formatTime(at, 'Not/AZone')).toBe('time unknown')
    expect(formatTime(at)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })
})

describe('links', () => {
  it('gives a link only under https://github.com/<owner>/<name>/, whatever text stands in for a part; a link that leaves it falsifies this', () => {
    const texts = [...HOSTILE, 'example', 'repo', 'f.txt', sha('a'), 'ABCDEF', sha('a').toUpperCase()]
    const check = (url: string | null, under: string): void => {
      if (url === null) return
      const parsed = new URL(url)
      expect(parsed.href).toBe(url)
      expect(parsed.origin).toBe('https://github.com')
      expect(parsed.username + parsed.password + parsed.search).toBe('')
      expect(url.startsWith(under)).toBe(true)
    }
    for (const text of texts) {
      const as = text as CommitSha
      check(pullUrl({ repo: { owner: text, name: 'repo' }, number: 1 }), `https://github.com/${text}/repo/pull/1`)
      check(pullUrl({ repo: { owner: 'example', name: text }, number: 1 }), `https://github.com/example/${text}/pull/1`)
      check(pullUrl({ repo: { owner: text, name: text }, number: 1 }), `https://github.com/${text}/${text}/pull/1`)
      check(commitUrl(repo, as), 'https://github.com/example/repo/commit/')
      check(fileUrl(repo, as, 'f.txt'), 'https://github.com/example/repo/blob/')
      check(fileUrl(repo, sha('a'), text), `https://github.com/example/repo/blob/${sha('a')}/`)
    }
  })

  it("names a file's place in the pull request's diff as GitHub does: diff- and the SHA-256 of its path; any path stays in the anchor", async () => {
    const pr = { repo, number: 7 }
    // The standard SHA-256 test value of "abc".
    expect(await pullFileUrl(pr, 'abc')).toBe(
      'https://github.com/example/repo/pull/7/changes#diff-ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    for (const path of HOSTILE) expect(await pullFileUrl(pr, path)).toMatch(/^https:\/\/github\.com\/example\/repo\/pull\/7\/changes#diff-[0-9a-f]{64}$/)
    expect(await pullFileUrl({ repo, number: 0 }, 'abc')).toBeNull()
  })

  it('refuses parts that fail their check instead of building something close', () => {
    for (const text of HOSTILE) {
      expect(pullUrl({ repo: { owner: text, name: 'repo' }, number: 1 })).toBeNull()
      expect(commitUrl(repo, text as CommitSha)).toBeNull()
    }
    for (const name of ['.', '..', '', 'a/b', 'a b']) expect(pullUrl({ repo: { owner: 'example', name }, number: 1 })).toBeNull()
    for (const path of ['', '.', '..', 'a/../b', 'a//b', '/a', 'a/', '\ud800']) expect(fileUrl(repo, sha('a'), path)).toBeNull()
    for (const number of [0, -1, 1.5, Number.NaN, Infinity]) expect(pullUrl({ repo, number })).toBeNull()
    expect(commitUrl(repo, sha('A') as CommitSha)).toBeNull()
    expect(commitUrl(repo, 'abc1234' as CommitSha)).toBeNull()
  })

  it('encodes a path so that decoding the link\'s path gives the file path back', () => {
    const paths = ['a b#c?d=e&f', '%2e%2e', 'é/日本/x', 'x\\y', 'a\nb', '<img src=x onerror=alert(1)>', "it's/100%.txt", 'a+b/c;d']
    for (const path of paths) {
      const url = fileUrl(repo, sha('a'), path)
      expect(url).not.toBeNull()
      const parsed = new URL(url as string)
      const prefix = `/example/repo/blob/${sha('a')}/`
      expect(parsed.pathname.startsWith(prefix)).toBe(true)
      expect(parsed.pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/')).toBe(path)
      expect(parsed.hash).toBe('')
      expect(url).not.toMatch(/[<>"\s]/)
    }
  })
})
