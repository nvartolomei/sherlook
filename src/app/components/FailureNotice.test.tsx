import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { EpochMs } from '../../github/types.ts'
import type { Failure } from '../types.ts'
import { HOSTILE, HOSTILE_ESCAPED, escaped, occurrences } from './comparison-test-support.ts'
import { FailureNotice } from './FailureNotice.tsx'
import { TOKEN_SETTINGS_URL } from './format.ts'
import { NEEDS_TOKEN, failureRemedy, failureText } from './text.ts'

const noop = (): void => {}
const AT = 1_790_000_000_000 as EpochMs

const FAILURES: readonly Failure[] = [
  { kind: 'unauthorized' },
  { kind: 'sso' },
  { kind: 'not-found' },
  { kind: 'rate-limited', resetAt: AT },
  { kind: 'rate-limited', resetAt: null },
  { kind: 'network' },
  { kind: 'forbidden' },
  { kind: 'http', status: 502 },
  { kind: 'graphql', messages: ['first', 'second'] },
  { kind: 'malformed' },
  { kind: 'aborted' },
  { kind: 'internal', message: 'boom' },
]

function draw(failure: Failure, retryAt: EpochMs | null = null, hasToken = true): string {
  return renderToStaticMarkup(<FailureNotice failure={failure} retryAt={retryAt} onRetry={noop} hasToken={hasToken} />)
}

describe('a failed request', () => {
  it('prints its sentence once, and Retry exactly where pressing it can help', () => {
    for (const failure of FAILURES) {
      const markup = draw(failure)
      const remedy = failureRemedy(failure)
      expect(occurrences(markup, escaped(failureText(failure, true)))).toBe(remedy === 'token' ? 0 : 1)
      expect(markup.includes('>Retry</button>')).toBe(remedy === 'retry' || remedy === 'wait' || remedy === 'authorize')
      expect(markup.includes(`href="${TOKEN_SETTINGS_URL}"`)).toBe(failure.kind === 'sso')
    }
  })

  it('draws nothing for a failure of the token, stored or not: its sentence stands beside the token field alone', () => {
    for (const hasToken of [false, true]) {
      const markup = draw({ kind: 'unauthorized' }, null, hasToken)
      expect(markup).toBe('')
      expect(markup).not.toContain(NEEDS_TOKEN)
    }
  })

  it('prints a message from GitHub or from an exception as text', () => {
    for (const failure of [
      { kind: 'graphql', messages: [HOSTILE] },
      { kind: 'internal', message: HOSTILE },
    ] as const) {
      const markup = draw(failure)
      expect(markup).toContain(HOSTILE_ESCAPED)
      expect(markup).not.toContain('<img')
    }
  })
})
