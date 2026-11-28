import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import EntryForm, { type EntryFormProps } from './EntryForm.tsx'
import { PR_URL } from './shell-test-support.ts'
import { INVALID_PULL_URL, NEEDS_TOKEN } from './text.ts'

function render(props: Partial<EntryFormProps> = {}): string {
  return renderToStaticMarkup(
    <EntryForm
      hasToken={false}
      url=""
      invalid={false}
      tokenNotice={null}
      onToken={() => {}}
      onOpen={() => true}
      onSignOut={() => {}}
      {...props}
    />,
  )
}

/// The markup of the `<input>` with this id.
function input(markup: string, id: string): string {
  const start = markup.indexOf(`<input id="${id}"`)
  return markup.slice(start, markup.indexOf('>', start) + 1)
}

describe('EntryForm', () => {
  it('starts the pull request draft from the address and the token draft empty, with or without a stored token, and says a stored token is stored without showing it', () => {
    for (const hasToken of [false, true]) {
      const markup = render({ hasToken, url: PR_URL })
      expect(input(markup, 'pr-url-input')).toContain(`value="${PR_URL}"`)
      expect(input(markup, 'gh-token-input')).toContain('type="password"')
      expect(input(markup, 'gh-token-input')).toContain('value=""')
      expect(input(markup, 'gh-token-input').includes('placeholder="stored;')).toBe(hasToken)
    }
  })

  it('offers sign out only when a token is stored', () => {
    expect(render({ hasToken: true })).toContain('sign out</button>')
    expect(render({ hasToken: false })).not.toContain('sign out')
  })

  it('puts the token sentence beside the token field, and marks the field', () => {
    const markup = render({ tokenNotice: NEEDS_TOKEN })
    expect(markup).toContain(`<div id="gh-token-notice" class="error" role="alert">${NEEDS_TOKEN}</div>`)
    expect(input(markup, 'gh-token-input')).toContain('aria-invalid="true"')
    expect(render()).not.toContain('gh-token-notice')
    expect(input(render(), 'gh-token-input')).toContain('aria-invalid="false"')
  })

  it('says so when the address holds text that is not a pull request URL, and shows that text escaped', () => {
    const evil = '"><img src=x onerror=alert(1)>'
    const markup = render({ url: evil, invalid: true })
    expect(markup).toContain(INVALID_PULL_URL)
    expect(markup).not.toContain('<img')
    expect(input(markup, 'pr-url-input')).toContain('value="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"')
    expect(render({ url: PR_URL })).not.toContain(INVALID_PULL_URL)
    expect(render()).not.toContain(INVALID_PULL_URL)
  })
})
