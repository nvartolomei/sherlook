import { memo, useState, type ReactNode, type SyntheticEvent } from 'react'
import { submitDrafts } from './entry.ts'
import { INVALID_PULL_URL } from './text.ts'

// Repository access cannot be filled in from the URL; the reader picks it.
// https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#pre-filling-fine-grained-personal-access-token-details-using-url-parameters
const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new?name=sherlook&contents=read&pull_requests=read'
const CLASSIC_TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=repo&description=sherlook'

/// The token and pull request fields.
///
/// Both fields are drafts: typing changes this component's state and nothing
/// else. The session hears of them only on submit. The parent keys this
/// component on `url`, so a new address starts a new draft.
export interface EntryFormProps {
  readonly hasToken: boolean
  /// The address's pull request as text: the canonical URL, the text that is
  /// not one, or '' on the start page.
  readonly url: string
  /// True when `url` is text from the address that is not a pull request URL.
  readonly invalid: boolean
  /// What to say beside the token field: a request needs a token, or GitHub
  /// refused the stored one. Null when the token is not the problem.
  readonly tokenNotice: string | null
  readonly onToken: (token: string) => void
  /// Returns false when the text is not a pull request URL.
  readonly onOpen: (text: string) => boolean
  readonly onSignOut: () => void
}

function EntryForm(props: EntryFormProps): ReactNode {
  const { hasToken, url, invalid, tokenNotice, onToken, onOpen, onSignOut } = props
  const [token, setToken] = useState('')
  const [pull, setPull] = useState(url)
  const [rejected, setRejected] = useState<string | null>(null)
  const refused = rejected === pull || (invalid && pull === url)

  function submit(event: SyntheticEvent): void {
    event.preventDefault()
    setRejected(submitDrafts({ token, pull }, url, onToken, onOpen))
    setToken('')
  }

  return (
    <form onSubmit={submit}>
      <div className="section">
        <div className="pr-input-row">
          <label htmlFor="gh-token-input">GitHub token:</label>
          <input
            id="gh-token-input"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
            placeholder={hasToken ? 'stored; type a new one to replace it' : 'ghp_...'}
            aria-invalid={tokenNotice !== null}
            aria-describedby={tokenNotice === null ? undefined : 'gh-token-notice'}
          />
          {hasToken && (
            <button type="button" onClick={onSignOut} title="Delete the token, the cache and the recent list">
              sign out
            </button>
          )}
        </div>
        {tokenNotice !== null && (
          <div id="gh-token-notice" className="error" role="alert">
            {tokenNotice}
          </div>
        )}
        <div className="helper">
          Use a read-only{' '}
          <a href={TOKEN_URL} target="_blank" rel="noreferrer" className="ext-link">
            [fine-grained token]
          </a>
          . For a private repository, pick its owner as resource owner and select the repository. If the owner isn't
          listed, use a{' '}
          <a href={CLASSIC_TOKEN_URL} target="_blank" rel="noreferrer" className="ext-link">
            [classic token]
          </a>{' '}
          with the <code>repo</code> scope; it can also write. The token stays in this browser and goes only to the
          GitHub API.
        </div>
      </div>

      <div className="section">
        <div className="pr-input-row">
          <label htmlFor="pr-url-input">PR URL:</label>
          <input
            id="pr-url-input"
            type="text"
            value={pull}
            onChange={(event) => setPull(event.target.value)}
            placeholder="https://github.com/owner/repo/pull/123"
            aria-invalid={refused}
            aria-describedby={refused ? 'pr-url-notice' : undefined}
          />
          <button type="submit">Fetch</button>
        </div>
        {refused && (
          <div id="pr-url-notice" className="error" role="alert">
            {INVALID_PULL_URL}
          </div>
        )}
      </div>
    </form>
  )
}

export default memo(EntryForm)
