import { describe, expect, it } from 'vitest'
import type { CommitSha } from '../core/types.ts'
import type { CommitParam, HeadParam, OldParam, PullParam, UrlState, ViewName } from './types.ts'
import { formatLocation, parseLocation, parsePullRequestUrl, pullRequestUrl } from './url.ts'

const commitSha = (text: string) => (/^[0-9a-f]{40}$/i.test(text) ? (text.toLowerCase() as CommitSha) : null)

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const C = 'c'.repeat(40)
const PR = { repo: { owner: 'example', name: 'repo' }, number: 7 }
const ABSENT = { kind: 'absent' } as const
// No focus and the interdiff: what a link that names neither asks for.
const WHOLE = { only: ABSENT, onlyOld: ABSENT, view: 'interdiff' } as const

// mulberry32
function seeded(seed: number) {
  let a = seed
  const next = () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]
  const text = (alphabet: string, min: number, max: number) =>
    Array.from({ length: min + int(max - min + 1) }, () => alphabet[int(alphabet.length)]).join('')
  return { int, pick, text }
}

const OWNER = 'abcXYZ019-'
const NAME = 'abcXYZ019-._'
const HOSTILE = ['"', '{', '}', ' ', '\n', '/', '\\', '%', '&', '=', '#', '?', '+', '<', "'", '\u0000', 'é', '\ud83d']

describe('parsePullRequestUrl', () => {
  it('accepts a pull request address in every form GitHub shows it; fails if a pasted one is refused', () => {
    const forms = [
      'https://github.com/example/repo/pull/7',
      'http://github.com/example/repo/pull/7',
      'github.com/example/repo/pull/7',
      'https://www.github.com/example/repo/pull/7',
      'www.github.com/example/repo/pull/7',
      'https://github.com/example/repo/pull/7/',
      'https://github.com/example/repo/pull/7/changes',
      'https://github.com/example/repo/pull/7/files',
      'https://github.com/example/repo/pull/7/files/',
      'https://github.com/example/repo/pull/7/commits',
      `https://github.com/example/repo/pull/7/commits/${A}`,
      'https://github.com/example/repo/pull/7/commits/abc1234',
      'https://github.com/example/repo/pull/7?diff=split&w=1',
      'https://github.com/example/repo/pull/7#discussion_r1',
      'https://github.com/example/repo/pull/7/files?w=1#diff-0',
      '  https://github.com/example/repo/pull/7\n',
    ]
    for (const form of forms) expect(parsePullRequestUrl(form), form).toEqual(PR)
  })

  it('keeps the name alphabet; fails if a dot, dash or underscore in a name is refused', () => {
    expect(parsePullRequestUrl('https://github.com/a-b/c.d_e-f/pull/123456789')).toEqual({
      repo: { owner: 'a-b', name: 'c.d_e-f' },
      number: 123456789,
    })
    expect(parsePullRequestUrl(`github.com/${'a'.repeat(39)}/${'b'.repeat(100)}/pull/1`)).not.toBeNull()
  })

  it('is anchored and strict; fails if any of these texts gives a pull request', () => {
    const refused = [
      '',
      'not-a-pr-url',
      'https://github.com/example/repo',
      'https://github.com/example/repo/pull/',
      'https://github.com/example/repo/pull/0',
      'https://github.com/example/repo/pull/07',
      'https://github.com/example/repo/pull/1234567890',
      'https://github.com/example/repo/pull/7x',
      'https://github.com/example/repo/pull/7/evil',
      'https://github.com/example/repo/pull/7/commits/xyz',
      'https://github.com/example/repo/pull/7/files/extra',
      'https://github.com/example/repo/issues/7',
      'https://github.com/example/./pull/7',
      'https://github.com/example/../pull/7',
      'https://github.com/exa_mple/repo/pull/7',
      'https://github.com/exa.mple/repo/pull/7',
      `https://github.com/${'a'.repeat(40)}/repo/pull/7`,
      `https://github.com/example/${'b'.repeat(101)}/pull/7`,
      'https://github.com//repo/pull/7',
      'https://github.com/example//pull/7',
      'https://gitlab.com/example/repo/pull/7',
      'https://github.com.evil.test/example/repo/pull/7',
      'https://evil.test/github.com/example/repo/pull/7',
      'https://evil.test/?u=https://github.com/example/repo/pull/7',
      'ftp://github.com/example/repo/pull/7',
      'https://api.github.com/example/repo/pull/7',
      'https://github.com/example/repo/pull/7 https://github.com/example/repo/pull/8',
      'https://github.com/example/repo/pull/7?a b',
      'x\nhttps://github.com/example/repo/pull/7',
    ]
    for (const text of refused) expect(parsePullRequestUrl(text), JSON.stringify(text)).toBeNull()
  })

  it('refuses a hostile character anywhere in the owner or the name; fails if one reaches a PullRef', () => {
    for (const bad of HOSTILE) {
      for (const [owner, name] of [
        [`ex${bad}ample`, 'repo'],
        [`${bad}example`, 'repo'],
        ['example', `re${bad}po`],
        ['example', `repo${bad}`],
      ]) {
        const text = `https://github.com/${owner}/${name}/pull/7`
        const parsed = parsePullRequestUrl(text)
        // '/', '?' and '#' can move the boundaries; what is accepted must still be made of the alphabets.
        if (parsed !== null) {
          expect(parsed.repo.owner, JSON.stringify(text)).toMatch(/^[A-Za-z0-9-]{1,39}$/)
          expect(parsed.repo.name, JSON.stringify(text)).toMatch(/^[A-Za-z0-9._-]{1,100}$/)
          expect(['/', '?', '#', ' ', '\n'], JSON.stringify(text)).toContain(bad)
        }
      }
    }
    expect(parsePullRequestUrl('https://github.com/exam"ple/repo/pull/7')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/example/re{po/pull/7')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/exam ple/repo/pull/7')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/example/re\npo/pull/7')).toBeNull()
    expect(parsePullRequestUrl('https://github.com/exam/ple/repo/pull/7')).toBeNull()
  })

  it('round-trips through the canonical URL; fails if pullRequestUrl of a parsed text parses to another pull request', () => {
    const random = seeded(1)
    for (let i = 0; i < 500; i++) {
      const pr = {
        repo: { owner: random.text(OWNER, 1, 39), name: random.text(NAME, 1, 100) },
        number: 1 + random.int(999_999_999),
      }
      if (pr.repo.name === '.' || pr.repo.name === '..') continue
      const url = pullRequestUrl(pr)
      expect(parsePullRequestUrl(url)).toEqual(pr)
      const suffix = random.pick(['', '/', '/files', '/changes', '/commits/0aF', '?x=1', '#top'])
      expect(parsePullRequestUrl(url + suffix)).toEqual(pr)
    }
  })
})

function randomState(random: ReturnType<typeof seeded>): UrlState {
  const sha = () => random.text('0123456789abcdef', 40, 40) as CommitSha
  const junk = () => {
    for (;;) {
      // A lone surrogate does not survive a query string, so it is replaced as the URL encoder would.
      const text = random.text(`abc019-._:/ ${HOSTILE.join('')}`, 1, 30).replaceAll('\ud83d', '\ufffd')
      if (text !== 'none' && commitSha(text) === null && parsePullRequestUrl(text) === null) return text
    }
  }
  const pull = (): PullParam => {
    const kind = random.int(4)
    if (kind === 0) return { kind: 'absent' }
    if (kind === 1) return { kind: 'invalid', text: junk() }
    const name = random.text(NAME, 1, 20)
    return {
      kind: 'pull',
      pr: {
        repo: { owner: random.text(OWNER, 1, 39), name: name === '.' || name === '..' ? 'repo' : name },
        number: 1 + random.int(99_999),
      },
    }
  }
  const head = (): HeadParam => {
    const kind = random.int(3)
    if (kind === 0) return { kind: 'default' }
    return kind === 1 ? { kind: 'sha', sha: sha() } : { kind: 'invalid', text: junk() }
  }
  const old = (): OldParam => (random.int(4) === 0 ? { kind: 'none' } : head())
  const one = (): CommitParam => {
    const kind = random.int(3)
    if (kind === 0) return ABSENT
    return kind === 1 ? { kind: 'sha', sha: sha() } : { kind: 'invalid', text: junk() }
  }
  const view = random.pick<ViewName>(['interdiff', 'new', 'old'])
  return { pull: pull(), commit: head(), base: old(), only: one(), onlyOld: one(), view }
}

describe('parseLocation and formatLocation', () => {
  const parse = (search: string) => parseLocation(search, commitSha)

  it('reads the pull request and the heads; fails if a named pull request or head is not the one in the state', () => {
    expect(parse(`?pull=https://github.com/example/repo/pull/7&commit=${A}&base=${B}`)).toEqual({
      pull: { kind: 'pull', pr: PR },
      commit: { kind: 'sha', sha: A },
      base: { kind: 'sha', sha: B },
      ...WHOLE,
    })
    expect(parse(`?pull=${encodeURIComponent('https://github.com/example/repo/pull/7/files')}`)).toEqual({
      pull: { kind: 'pull', pr: PR },
      commit: { kind: 'default' },
      base: { kind: 'default' },
      ...WHOLE,
    })
  })

  it('gives the start page for no pull; fails if an empty or missing parameter is anything but absent or default', () => {
    const start = { pull: ABSENT, commit: { kind: 'default' }, base: { kind: 'default' }, ...WHOLE }
    for (const search of ['', '?', '?pull=', '?pull=&commit=&base=', '?other=1', '?only=&onlyold=', '?view=']) {
      expect(parse(search), search).toEqual(start)
    }
  })

  it('reads base=none as the empty old version and only that spelling', () => {
    expect(parse('?base=none').base).toEqual({ kind: 'none' })
    expect(parse('?base=None').base).toEqual({ kind: 'invalid', text: 'None' })
    expect(parse('?commit=none').commit).toEqual({ kind: 'invalid', text: 'none' })
  })

  it('takes only 40 hex digits for a head; fails if an abbreviated SHA or a ref name becomes a sha', () => {
    for (const text of ['abc1234', A.slice(1), `${A}0`, 'main', `${A}/..`, ` ${A}`, 'g'.repeat(40)]) {
      const search = `?commit=${encodeURIComponent(text)}&base=${encodeURIComponent(text)}`
      expect(parse(search).commit, text).toEqual({ kind: 'invalid', text })
      expect(parse(search).base, text).toEqual({ kind: 'invalid', text })
    }
    expect(parse(`?commit=${A.toUpperCase()}`).commit).toEqual({ kind: 'sha', sha: A })
  })

  it('keeps an invalid pull as text only', () => {
    expect(parse('?pull=not-a-pr-url').pull).toEqual({ kind: 'invalid', text: 'not-a-pr-url' })
    expect(parse('?pull=https://github.com/a"b/c/pull/1').pull).toEqual({
      kind: 'invalid',
      text: 'https://github.com/a"b/c/pull/1',
    })
  })

  it('writes the canonical form, leaving out defaults', () => {
    expect(formatLocation(parse(''))).toBe('')
    expect(formatLocation(parse('?commit=&base='))).toBe('')
    expect(formatLocation(parse('?pull=github.com/example/repo/pull/7/files?w=1'))).toBe(
      '?pull=https://github.com/example/repo/pull/7',
    )
    expect(
      formatLocation(parse(`?base=none&x=1&commit=${A.toUpperCase()}&pull=www.github.com/example/repo/pull/7/`)),
    ).toBe(`?pull=https://github.com/example/repo/pull/7&commit=${A}&base=none`)
    expect(
      formatLocation({
        pull: { kind: 'pull', pr: PR },
        commit: { kind: 'default' },
        base: { kind: 'sha', sha: B as CommitSha },
        ...WHOLE,
      }),
    ).toBe(`?pull=https://github.com/example/repo/pull/7&base=${B}`)
  })

  it('reads only and onlyold as one commit each; fails if a focus named in a link is not the one in the state', () => {
    const state = parse(`?pull=github.com/example/repo/pull/7&commit=${A}&base=${B}&only=${C.toUpperCase()}&onlyold=${A}`)
    expect(state.only).toEqual({ kind: 'sha', sha: C })
    expect(state.onlyOld).toEqual({ kind: 'sha', sha: A })
    expect(parse(`?only=${C}`).onlyOld).toEqual(ABSENT)
    expect(parse(`?only=${C}&only=${A}`).only).toEqual({ kind: 'sha', sha: C })
  })

  it('takes only 40 hex digits for a focus; fails if other text becomes a sha or is dropped unseen', () => {
    for (const text of ['abc1234', C.slice(1), `${C}0`, 'main', 'none', ` ${C}`, 'g'.repeat(40)]) {
      const search = `?only=${encodeURIComponent(text)}&onlyold=${encodeURIComponent(text)}`
      expect(parse(search).only, text).toEqual({ kind: 'invalid', text })
      expect(parse(search).onlyOld, text).toEqual({ kind: 'invalid', text })
    }
  })

  it('reads onlyold without only as a focus; fails if a link to a commit of the old version alone loses it', () => {
    for (const search of [`?onlyold=${A}`, `?only=&onlyold=${A}`]) {
      expect(parse(search).only, search).toEqual(ABSENT)
      expect(parse(search).onlyOld, search).toEqual({ kind: 'sha', sha: A })
      expect(formatLocation(parse(search)), search).toBe(`?onlyold=${A}`)
    }
    expect(parse('?onlyold=junk').onlyOld).toEqual({ kind: 'invalid', text: 'junk' })
    expect(formatLocation(parse('?onlyold=junk'))).toBe('?onlyold=junk')
  })

  it('reads view as new or old and anything else as the interdiff; fails if another value names a view or is written back', () => {
    expect(parse('?view=new').view).toBe('new')
    expect(parse('?view=old').view).toBe('old')
    expect(parse('?view=old&view=new').view).toBe('old')
    for (const search of ['', '?view=', '?view=interdiff', '?view=New', '?view=old%20', '?view=both', `?view=${A}`]) {
      expect(parse(search).view, search).toBe('interdiff')
      expect(formatLocation(parse(search)), search).toBe('')
    }
  })

  it('writes view last and never the interdiff; fails if a link to a view loses it or a plain link grows', () => {
    const pull = '?pull=https://github.com/example/repo/pull/7'
    expect(formatLocation(parse(`?view=new&onlyold=${A}&only=${C}&base=${B}&commit=${B}&pull=github.com/example/repo/pull/7`))).toBe(
      `${pull}&commit=${B}&base=${B}&only=${C}&onlyold=${A}&view=new`,
    )
    expect(formatLocation(parse(`${pull}&view=old`))).toBe(`${pull}&view=old`)
    expect(formatLocation({ ...parse(`${pull}&commit=${A}`), view: 'interdiff' })).toBe(`${pull}&commit=${A}`)
  })

  it('writes only and onlyold after the heads; fails if a link without a focus changes or one with a focus loses it', () => {
    const pull = '?pull=https://github.com/example/repo/pull/7'
    expect(formatLocation(parse(`?onlyold=${A}&only=${C}&base=none&commit=${B}&pull=github.com/example/repo/pull/7`))).toBe(
      `${pull}&commit=${B}&base=none&only=${C}&onlyold=${A}`,
    )
    expect(formatLocation(parse(`${pull}&only=${C}`))).toBe(`${pull}&only=${C}`)
    expect(formatLocation(parse(`${pull}&only=abc&onlyold=x%20y`))).toBe(`${pull}&only=abc&onlyold=x+y`)
    expect(formatLocation(parse(`${pull}&commit=${A}&base=${B}`))).toBe(`${pull}&commit=${A}&base=${B}`)
  })

  it('parse after format is the identity; fails if any state a URL can name is not read back as written', () => {
    const random = seeded(2)
    for (let i = 0; i < 2000; i++) {
      const state = randomState(random)
      const search = formatLocation(state)
      expect(search === '' || search.startsWith('?')).toBe(true)
      expect(parse(search), search).toEqual(state)
      expect(formatLocation(parse(search))).toBe(search)
    }
  })

  it('lets no text through unchecked; fails if a pull request or a sha of the state is not of the validated form', () => {
    const random = seeded(3)
    const pieces = [
      'pull=', 'commit=', 'base=', 'only=', 'onlyold=', 'view=', 'new', 'old', '&', '?', 'https://github.com/', 'example', '/', 'repo', '/pull/', '7', 'none',
      A, B.toUpperCase(), 'abc1234', '%22', '%0A', '%2F', '%zz', '+', '..', ...HOSTILE,
    ]
    for (let i = 0; i < 5000; i++) {
      const search = Array.from({ length: random.int(14) }, () => random.pick(pieces)).join('')
      const state = parse(search)
      if (state.pull.kind === 'pull') {
        expect(state.pull.pr.repo.owner, search).toMatch(/^[A-Za-z0-9-]{1,39}$/)
        expect(state.pull.pr.repo.name, search).toMatch(/^[A-Za-z0-9._-]{1,100}$/)
        expect(Number.isSafeInteger(state.pull.pr.number) && state.pull.pr.number > 0, search).toBe(true)
      }
      for (const head of [state.commit, state.base, state.only, state.onlyOld]) {
        if (head.kind === 'sha') expect(head.sha, search).toMatch(/^[0-9a-f]{40}$/)
      }
      expect(['interdiff', 'new', 'old'], search).toContain(state.view)
      const written = formatLocation(state)
      expect(parse(written), search).toEqual(state)
      expect(written).toMatch(/^(\?[\x21-\x7e]+)?$/)
    }
  })
})
