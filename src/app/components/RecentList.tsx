import { memo, type MouseEvent, type ReactNode } from 'react'
import type { RecentPullRequest } from '../types.ts'

/// The start page's list of pull requests opened before.
export interface RecentListProps {
  readonly recent: readonly RecentPullRequest[]
  /// Opens the pull request at this URL.
  readonly onOpen: (url: string) => boolean
}

const CANONICAL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/

function RecentList({ recent, onOpen }: RecentListProps): ReactNode {
  if (recent.length === 0) return null

  // A click with a modifier key or another button is left to the browser,
  // which opens the row's address in a new tab or window.
  function open(event: MouseEvent, url: string): void {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onOpen(url)
  }

  return (
    <div className="section">
      <h2>## recently reviewed</h2>
      <div className="timeline-wrapper">
        <div className="timeline recent">
          <div className="recent-head">
            <span>PR</span>
            <span>title</span>
          </div>
          {recent.map(({ url, title }, index) => {
            const parts = CANONICAL.exec(url)
            return (
              <a
                key={index}
                className="recent-row"
                href={`?pull=${encodeURIComponent(url)}`}
                onClick={(event) => open(event, url)}
              >
                <span className="nowrap-parts">
                  {parts === null ? (
                    url
                  ) : (
                    <>
                      <span>{parts[1]}</span>/<wbr />
                      <span>
                        {parts[2]}#{parts[3]}
                      </span>
                    </>
                  )}
                </span>
                <span>{title}</span>
              </a>
            )
          })}
        </div>
      </div>
    </div>
  )
}

export default memo(RecentList)
