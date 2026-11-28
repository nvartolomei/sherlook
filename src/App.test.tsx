import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import App from './App.tsx'
import type { ComparisonSectionProps } from './app/components/ComparisonSection.tsx'
import EntryForm from './app/components/EntryForm.tsx'
import HistoryTable from './app/components/HistoryTable.tsx'
import RecentList from './app/components/RecentList.tsx'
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
import { INVALID_PULL_URL, NEEDS_TOKEN } from './app/components/text.ts'

const handed = vi.hoisted(() => ({ props: null as ComparisonSectionProps | null }))

// The comparison section has its own tests. Here it is a stub that prints
// the props the shell hands it and keeps them for the test to call.
vi.mock('./app/components/ComparisonSection.tsx', () => ({
  ComparisonSection: (props: ComparisonSectionProps) => {
    handed.props = props
    return (
      <section data-stub="comparison">
        {`${props.pr.repo.owner}/${props.pr.repo.name}#${props.pr.number} ${props.comparison.kind} hasToken=${props.hasToken}`}
      </section>
    )
  },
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
    oldChoices: [],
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
  it('draws the start page: the form and the recent list, titled "sherlook", with no history section', () => {
    const markup = render(START)
    expect(markup).toContain('<title>sherlook</title>')
    expect(markup).toContain('## recently reviewed')
    expect(markup).toContain('id="pr-url-input"')
    expect(markup).not.toContain('## history')
    expect(markup).not.toContain('data-stub')
  })

  it('says an address that names no pull request is invalid, and loads nothing for it', () => {
    const markup = render({ ...START, hasToken: true, pull: { kind: 'invalid', text: 'not-a-pr-url' } })
    expect(markup).toContain(INVALID_PULL_URL)
    expect(markup).toContain('value="not-a-pr-url"')
    expect(markup).toContain('## recently reviewed')
    expect(markup).not.toMatch(/Loading/i)
    expect(markup).not.toContain('## history')
    expect(markup).toContain('<title>sherlook</title>')
  })

  it('draws a pull request: its address in the field, its history, its title in the document title', () => {
    const markup = render(view(pullView({ shown: HISTORY, fetch: DONE })))
    expect(markup).toContain('<title>+- example/repo#7 Add the thing — sherlook</title>')
    expect(markup).toContain(`value="${PR_URL}"`)
    expect(markup).toContain('## history')
    expect(markup).toContain('data-row="2"')
    expect(markup).not.toContain('## recently reviewed')
  })

  it('titles a pull request whose history is not known yet by its name alone', () => {
    const markup = render(view(pullView({ shown: null, fetch: { state: 'loading' } })))
    expect(markup).toContain('<title>+- example/repo#7 — sherlook</title>')
    expect(markup).toContain('Loading the pull request from GitHub')
  })

  it('draws the comparison section exactly when the view has a comparison, with the pull request and hasToken', () => {
    expect(render(view(withComparison(null)))).not.toContain('data-stub')
    expect(render(view(withComparison(named())))).toContain('example/repo#7 named hasToken=true</section>')
    expect(render(view(withComparison({ kind: 'unnamed', param: 'commit', text: 'abc' }), false))).toContain(
      'example/repo#7 unnamed hasToken=false</section>',
    )
  })

  it('hands the comparison section the session\'s own methods: a choice made there reaches the session unchanged', () => {
    const calls: string[] = []
    renderToStaticMarkup(<App session={fakeSession(view(withComparison(named())), calls)} />)
    const props = handed.props as ComparisonSectionProps
    props.onSelectCommit(4)
    props.onSelectCommit(null)
    props.onSelectView('old')
    props.onLoadView('new')
    props.onCheckCommits()
    props.onSelectOld('none')
    props.onRetry()
    expect(calls).toEqual(['selectCommit 4', 'selectCommit null', 'selectView old', 'loadView new', 'checkCommits', 'selectOld none', 'retry'])
  })

  it('writes a pull request title as text, in the page and in the document title', () => {
    const evil = '</title><img src=x onerror=alert(1)>'
    const markup = render(view(pullView({ shown: { ...HISTORY, snapshot: { ...HISTORY.snapshot, title: evil } }, fetch: DONE })))
    expect(markup.split('<img').length - 1).toBe(1)
    expect(markup).toContain('<img src="./git.svg"')
    expect(markup.split('</title>').length - 1).toBe(1)
  })
})

describe('typing', () => {
  it('redraws nothing below the form: each shell component is memoised and takes the session\'s own methods', () => {
    for (const component of [EntryForm, HistoryTable, RecentList]) {
      expect((component as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'))
    }
  })
})

describe('the sentence beside the token field', () => {
  const failed = (failure: Failure) => ({ state: 'failed', failure, retryAt: null }) as const

  it('asks for a token when the pull request waits for one', () => {
    const markup = render(view(pullView({ shown: null, fetch: { state: 'needs-token' } }), false))
    expect(tokenNotice(markup)).toBe(NEEDS_TOKEN)
  })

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

  it('is the only place the page speaks of the token: the history under it says that it is not loaded', () => {
    const waiting = render(view(pullView({ shown: null, fetch: { state: 'needs-token' } }), false))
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
