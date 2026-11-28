import { memo } from 'react'
import type { ReactNode } from 'react'
import type { EpochMs } from '../../github/types.ts'
import type { Failure } from '../types.ts'
import { TOKEN_SETTINGS_URL, unreachable } from './format.ts'
import { failureNotice, failureRemedy } from './text.ts'
import type { FailureRemedy } from './text.ts'

const RETRY = 'Retry'
const OPEN_TOKEN_SETTINGS = 'open the token settings on GitHub'

/// Asks the session to request again what failed. One press retries every
/// failed part of the page, so one button is enough for a failure that
/// several parts share.
export function RetryButton({ onRetry }: { onRetry: () => void }): ReactNode {
  return (
    <button type="button" className="failure-retry" onClick={onRetry}>
      {RETRY}
    </button>
  )
}

/// One failed request: the sentence, and the control that stands beside it.
/// A failure of the token draws nothing here: its sentence stands beside
/// the token field, and the part that failed says only that it is not loaded.
export interface FailureNoticeProps {
  readonly failure: Failure
  /// When the session will retry by itself; null when it will not.
  readonly retryAt: EpochMs | null
  readonly onRetry: () => void
  /// `View.hasToken`.
  readonly hasToken: boolean
}

function remedyControls(remedy: Exclude<FailureRemedy, 'token'>, retry: string | null, onRetry: () => void): ReactNode {
  switch (remedy) {
    case 'none':
      return null
    case 'authorize':
      return (
        <>
          <a className="ext-link" href={TOKEN_SETTINGS_URL} target="_blank" rel="noreferrer">
            {OPEN_TOKEN_SETTINGS}
          </a>
          <RetryButton onRetry={onRetry} />
        </>
      )
    case 'wait':
      return (
        <>
          {retry === null ? null : <span className="dim">{retry}</span>}
          <RetryButton onRetry={onRetry} />
        </>
      )
    case 'retry':
      return <RetryButton onRetry={onRetry} />
    default:
      return unreachable(remedy, null)
  }
}

export const FailureNotice = memo(function FailureNotice({
  failure,
  retryAt,
  onRetry,
  hasToken,
}: FailureNoticeProps): ReactNode {
  const remedy = failureRemedy(failure)
  if (remedy === 'token') return null
  const { sentence, retry } = failureNotice(failure, retryAt, hasToken)
  return (
    <div className="failure" role="alert" data-failure={failure.kind}>
      <span className="error">{sentence}</span>
      {remedyControls(remedy, retry, onRetry)}
    </div>
  )
})
