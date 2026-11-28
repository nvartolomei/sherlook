import type { ReactNode } from 'react'

/// The mark of a request in flight. It stands before the words that say
/// what is loading and is never the only sign of it.
export function Spinner(): ReactNode {
  return <span className="spinner" aria-hidden="true" />
}
