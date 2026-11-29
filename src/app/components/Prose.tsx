import { Fragment } from 'react'
import type { ReactNode } from 'react'
import { BRANCH_NAME } from './format.ts'
import { BRANCH_MEANS } from './text.ts'

/// A sentence of `text.ts` as the page draws it: each branch name in it
/// (`branchName`) set apart as a label, which says what the branch is to a
/// reader who points at it.
export function Prose({ text }: { text: string }): ReactNode {
  const parts = text.split(new RegExp(BRANCH_NAME, 'g'))
  if (parts.length === 1) return text
  // `split` with a capture gives the text, then a name, then the text, and so on.
  return parts.map((part, index) =>
    index % 2 === 0 ? (
      <Fragment key={index}>{part}</Fragment>
    ) : (
      <code key={index} className="branch" title={BRANCH_MEANS}>
        {part}
      </code>
    ),
  )
}
