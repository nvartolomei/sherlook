import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RecentPullRequest } from '../types.ts'
import RecentList from './RecentList.tsx'
import { PR_URL } from './shell-test-support.ts'

function render(recent: readonly RecentPullRequest[]): string {
  return renderToStaticMarkup(<RecentList recent={recent} onOpen={() => true} />)
}

describe('RecentList', () => {
  it('draws nothing for an empty list', () => {
    expect(render([])).toBe('')
  })

  it('lists each pull request as owner/name#number with its title, linked to this page with that pull request', () => {
    const markup = render([
      { url: PR_URL, title: 'Add the thing' },
      { url: 'https://github.com/other/repo.name/pull/12', title: 'Another' },
    ])
    expect(markup).toContain('## recently reviewed')
    expect(markup).toContain(`href="?pull=${encodeURIComponent(PR_URL)}"`)
    expect(markup).toContain('<span>example</span>/<wbr/><span>repo#7</span>')
    expect(markup).toContain('<span>Add the thing</span>')
    expect(markup).toContain('<span>other</span>/<wbr/><span>repo.name#12</span>')
    expect(markup.split('<a ').length - 1).toBe(2)
  })

  it('links nowhere but to this page: every href is a query of this page, whatever the stored text is', () => {
    const stored = ['javascript:alert(1)', 'https://evil.example/?pull=1', '//evil.example', PR_URL, '&commit=abc#x']
    const markup = render(stored.map((url) => ({ url, title: 't' })))
    const hrefs = [...markup.matchAll(/href="([^"]*)"/g)].map((match) => match[1])
    expect(hrefs).toHaveLength(stored.length)
    for (const href of hrefs) expect(href).toMatch(/^\?pull=[A-Za-z0-9%._~!*'()-]*$/)
  })

  it('writes a stored title and a stored URL as text', () => {
    const evil = '<img src=x onerror=alert(1)>'
    const markup = render([{ url: evil, title: evil }])
    expect(markup).not.toContain('<img')
    expect(markup.split('&lt;img src=x onerror=alert(1)&gt;').length - 1).toBe(2)
  })
})
