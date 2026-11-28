import { describe, expect, it } from 'vitest'
import { submitDrafts } from './entry.ts'

/// A small seeded generator (mulberry32), so a failing case can be replayed.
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

const TOKENS = ['', ' ', '\t\n', 'ghp_abc', '  ghp_abc  ']
const ADDRESS = 'https://github.com/example/repo/pull/7'
const PULLS = ['', '  ', ADDRESS, ` ${ADDRESS} `, 'https://github.com/example/repo/pull/8', 'not a url', ' example/repo#7 ']
const ADDRESSES = ['', ADDRESS, 'not a url']

function submit(token: string, pull: string, accepts: boolean, address = ''): { calls: string[]; rejected: string | null } {
  const calls: string[] = []
  const rejected = submitDrafts(
    { token, pull },
    address,
    (text) => calls.push(`token ${text}`),
    (text) => {
      calls.push(`open ${text}`)
      return accepts
    },
  )
  return { calls, rejected }
}

describe('submitDrafts', () => {
  it('for every pair of drafts: the token goes only to onToken, first, and only when the field holds one; the pull request is opened unless a token came with a blank field or with the address\'s own text', () => {
    const next = random(7)
    for (let i = 0; i < 1000; i++) {
      const token = TOKENS[Math.floor(next() * TOKENS.length)]
      const pull = PULLS[Math.floor(next() * PULLS.length)]
      const address = ADDRESSES[Math.floor(next() * ADDRESSES.length)]
      const accepts = next() < 0.5
      const { calls, rejected } = submit(token, pull, accepts, address)
      const gaveToken = token.trim() !== ''
      const opens = !(gaveToken && (pull.trim() === '' || pull.trim() === address))
      expect(calls, `${JSON.stringify({ token, pull, address })}`).toEqual([
        ...(gaveToken ? [`token ${token}`] : []),
        ...(opens ? [`open ${pull}`] : []),
      ])
      expect(rejected).toBe(opens && !accepts ? pull : null)
    }
  })

  it('keeps the comparison the address names when a token is entered on it: nothing is opened, since opening names the pull request alone', () => {
    expect(submit('ghp_abc', ADDRESS, true, ADDRESS)).toEqual({ calls: ['token ghp_abc'], rejected: null })
    expect(submit('ghp_abc', ` ${ADDRESS} `, true, ADDRESS).calls).toEqual(['token ghp_abc'])
  })

  it('opens the pull request on a Fetch without a token, also the address\'s own, and with a token when the field names another', () => {
    expect(submit('', ADDRESS, true, ADDRESS).calls).toEqual([`open ${ADDRESS}`])
    const other = 'https://github.com/example/repo/pull/8'
    expect(submit('ghp_abc', other, true, ADDRESS).calls).toEqual(['token ghp_abc', `open ${other}`])
  })

  it('returns the text the session refused, so the form can say it is not a pull request URL', () => {
    expect(submit('', 'not a url', false)).toEqual({ calls: ['open not a url'], rejected: 'not a url' })
    expect(submit('', '', false).rejected).toBe('')
  })

  it('stores a token given alone without calling an empty field an invalid URL', () => {
    expect(submit('ghp_abc', '', false)).toEqual({ calls: ['token ghp_abc'], rejected: null })
  })
})
