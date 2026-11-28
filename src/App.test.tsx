import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import App from './App.tsx'
import type { ComparisonSectionProps } from './app/components/ComparisonSection.tsx'
import type { ComparisonView, Failure, PullView, View } from './app/types.ts'
import {
  DONE,
  MINUTE,
  PR_URL,
  T0,
  TOKEN,
  fakeSession,
  head,
  pullView,
  sha,
  shown,
  view,
} from './app/components/shell-test-support.ts'
import { INVALID_PULL_URL, NEEDS_TOKEN, failureText } from './app/components/text.ts'

// The comparison section has its own tests. Here it is a stub that prints
// the props the shell hands it.
vi.mock('./app/components/ComparisonSection.tsx', () => ({
  ComparisonSection: (props: ComparisonSectionProps) => (
    <section data-stub="comparison">
      {`${props.pr.repo.owner}/${props.pr.repo.name}#${props.pr.number} ${props.comparison.kind} hasToken=${props.hasToken} printList=${props.printList} printResult=${props.printResult}`}
    </section>
  ),
}))

const START: View = { hasToken: false, recent: [{ url: PR_URL, title: 'Add the thing' }], pull: { kind: 'none' } }

const HISTORY = shown([
  head('created', sha(0xa11ce01), T0),
  head('force-push', sha(0xa11ce02), T0 + MINUTE, { isOld: true }),
  head('force-push', sha(0xa11ce03), T0 + 2 * MINUTE, { isNew: true }),
])

type Named = Extract<ComparisonView, { kind: 'named' }>

function named(parts: Partial<Named> = {}): ComparisonView {
  return {
    kind: 'named',
    key: 'pair',
    sides: 'pair whole',
    selection: { new: { sha: sha(0xa11ce03), row: 2 }, old: { sha: sha(0xa11ce02), row: 1 } },
    old: { state: 'resolving' },
    new: { state: 'resolving' },
    focus: null,
    view: { shown: 'interdiff', available: ['interdiff', 'new', 'old'] },
    four: null,
    result: { state: 'pending' },
    views: { interdiff: { four: null, result: { state: 'pending' }, full: {} }, new: null, old: null },
    commits: { state: 'pending' },
    ...parts,
  }
}

function withComparison(comparison: ComparisonView | null): PullView {
  return pullView({ shown: HISTORY, fetch: DONE }, comparison)
}

function render(shownView: View): string {
  return renderToStaticMarkup(<App session={fakeSession(shownView)} />)
}

/// The sentence beside the token field, or null when there is none.
function tokenNotice(markup: string): string | null {
  const found = /<div id="gh-token-notice"[^>]*>([^<]*)<\/div>/.exec(markup)
  return found === null ? null : found[1]
}

describe('App', () => {
  it('draws the start page: the form and the recent list, titled "sherlook", with no pushes section', () => {
    const markup = render(START)
    expect(markup).toContain('<title>sherlook</title>')
    expect(markup).toContain('## recently reviewed')
    expect(markup).toContain('id="pr-url-input"')
    expect(markup).not.toContain('## pushes')
    expect(markup).not.toContain('data-stub')
  })

  it('says an address that names no pull request is invalid, and loads nothing for it', () => {
    const markup = render({ ...START, hasToken: true, pull: { kind: 'invalid', text: 'not-a-pr-url' } })
    expect(markup).toContain(INVALID_PULL_URL)
    expect(markup).toContain('value="not-a-pr-url"')
    expect(markup).toContain('## recently reviewed')
    expect(markup).not.toMatch(/Loading/i)
    expect(markup).not.toContain('## pushes')
    expect(markup).toContain('<title>sherlook</title>')
  })

  it('draws a pull request: its address in the field, its pushes, its title in the document title, or its name alone while the pushes are not known', () => {
    const markup = render(view(pullView({ shown: HISTORY, fetch: DONE })))
    expect(markup).toContain('<title>+- example/repo#7 Add the thing — sherlook</title>')
    expect(markup).toContain(`value="${PR_URL}"`)
    expect(markup).toContain('## pushes')
    expect(markup).toContain('aria-current="true"')
    expect(markup).not.toContain('## recently reviewed')
    const loading = render(view(pullView({ shown: null, fetch: { state: 'loading' } })))
    expect(loading).toContain('<title>+- example/repo#7 — sherlook</title>')
    expect(loading).toContain('Loading the pull request from GitHub')
  })

  it('draws the commits and the files exactly when the address names a pair, with the pull request and hasToken', () => {
    expect(render(view(withComparison(null)))).not.toContain('data-stub')
    expect(render(view(withComparison({ kind: 'unnamed', param: 'commit', text: 'abc' })))).not.toContain('data-stub')
    expect(render(view(withComparison(named())))).toContain('example/repo#7 named hasToken=true')
    expect(render(view(withComparison(named()), false))).toContain('example/repo#7 named hasToken=false')
  })

  it('writes a pull request title as text, in the page and in the document title', () => {
    const evil = '</title><img src=x onerror=alert(1)>'
    const markup = render(view(pullView({ shown: { ...HISTORY, snapshot: { ...HISTORY.snapshot, title: evil } }, fetch: DONE })))
    expect(markup.split('<img').length - 1).toBe(1)
    expect(markup).toContain('<img src="./git.svg"')
    expect(markup.split('</title>').length - 1).toBe(1)
  })
})

describe('the sentence beside the token field', () => {
  const failed = (failure: Failure) => ({ state: 'failed', failure, retryAt: null }) as const

  it('says the token is invalid when GitHub refused it, whichever request was refused', () => {
    const refused = failed({ kind: 'unauthorized' })
    const views: PullView[] = [
      pullView({ shown: null, fetch: refused }),
      withComparison(named({ old: refused })),
      withComparison(named({ new: refused })),
      withComparison(named({ result: { ...refused, partial: null } })),
      withComparison(named({ commits: refused })),
    ]
    for (const pull of views) {
      expect(tokenNotice(render(view(pull)))).toBe('Token invalid or expired')
      expect(tokenNotice(render(view(pull, false)))).toBe(NEEDS_TOKEN)
    }
  })

  it('covers a commit check that was refused for the token, which no other part reports', () => {
    const refused = { state: 'failed', failure: { kind: 'unauthorized' } } as const
    const commits = { state: 'ready', pairs: [], checks: [{ state: 'none' }, refused], unlisted: { old: 0, new: 0 } } as const
    expect(tokenNotice(render(view(withComparison(named({ commits })))))).toBe('Token invalid or expired')
    expect(tokenNotice(render(view(withComparison(named({ commits: { ...commits, checks: [{ state: 'refused' }] } })))))).toBeNull()
  })

  it('asks for a token when the pull request waits for one, and is the only place the page speaks of the token: the history under it says that it is not loaded', () => {
    const waiting = render(view(pullView({ shown: null, fetch: { state: 'needs-token' } }), false))
    expect(tokenNotice(waiting)).toBe(NEEDS_TOKEN)
    expect(waiting.split(NEEDS_TOKEN).length - 1).toBe(1)
    expect(waiting).toContain('Pull request not loaded')
    const refused = render(view(pullView({ shown: null, fetch: failed({ kind: 'unauthorized' }) })))
    expect(refused.split('Token invalid or expired').length - 1).toBe(1)
    expect(refused).toContain('Pull request not loaded')
  })

  it('is absent when the token is not the problem', () => {
    const views: View[] = [
      START,
      view(pullView({ shown: HISTORY, fetch: DONE })),
      view(pullView({ shown: null, fetch: { state: 'loading' } })),
      view(pullView({ shown: null, fetch: failed({ kind: 'network' }) })),
      view(pullView({ shown: null, fetch: failed({ kind: 'sso' }) })),
      view(withComparison(named({ result: { ...failed({ kind: 'rate-limited', resetAt: null }), partial: null } }))),
    ]
    for (const each of views) expect(tokenNotice(render(each))).toBeNull()
  })
})

describe('a failure that several parts share', () => {
  const network = { state: 'failed', failure: { kind: 'network' }, retryAt: null } as const
  const Retry = '>Retry</button>'

  it('is printed once, with one Retry, by the first part in page order; the others say only that they are not loaded', () => {
    const shared = named({ old: network, new: network, commits: network, result: { ...network, partial: null } })
    const markup = render(view(withComparison(shared)))
    expect(markup.split(failureText(network.failure, true)).length - 1).toBe(1)
    expect(markup.split(Retry).length - 1).toBe(1)
    expect(markup.slice(markup.indexOf('data-side="old"'), markup.indexOf('data-side="new"'))).toContain(Retry)
    expect(markup).toContain('printList=false printResult=false')

    // The pull request's own fetch comes first: a cached history that failed to refresh prints it on the heading's line.
    const refreshed = render(view(pullView({ shown: { ...HISTORY, from: 'cache' }, fetch: network }, shared)))
    expect(refreshed.split(Retry).length - 1).toBe(1)
    expect(refreshed.slice(refreshed.indexOf('pushes-head'), refreshed.indexOf('section-note'))).toContain(Retry)
    expect(refreshed).toContain('printList=false printResult=false')
  })

  it('is two sentences when the failures differ', () => {
    const other = { state: 'failed', failure: { kind: 'http', status: 502 }, retryAt: null } as const
    const markup = render(view(withComparison(named({ old: network, new: other, result: { ...other, partial: null } }))))
    expect(markup).toContain(failureText(network.failure, true))
    expect(markup).toContain(failureText(other.failure, true))
    expect(markup.split(Retry).length - 1).toBe(2)
    expect(markup).toContain('printList=false printResult=false')
    const later = render(view(withComparison(named({ result: { ...other, partial: null } }))))
    expect(later).toContain('printList=false printResult=true')
  })
})

describe('the token', () => {
  it('is in no markup: the page is drawn from the view, which says only whether a token is stored', () => {
    const views: View[] = [
      { ...START, hasToken: true },
      view(pullView({ shown: HISTORY, fetch: DONE })),
      view(pullView({ shown: null, fetch: { state: 'failed', failure: { kind: 'unauthorized' }, retryAt: null } })),
      view(withComparison(named())),
    ]
    for (const each of views) {
      const session = Object.assign(fakeSession(each), { token: TOKEN })
      const markup = renderToStaticMarkup(<App session={session} />)
      expect(markup).not.toContain(TOKEN)
      expect(markup).toMatch(/<input id="gh-token-input" type="password"[^>]* value=""/)
    }
  })
})
