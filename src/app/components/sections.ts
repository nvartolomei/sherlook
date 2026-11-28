import type { ComparisonView } from '../types.ts'

/// A section of a pull request's page: the id of its element, and the word
/// its heading and the side nav show.
export type SectionName = 'pushes' | 'commits' | 'files'

/// True when the comparison lists its commits. A pending list under a
/// blocked result waits for a base that is not coming, so it is left out.
export function listsCommits(comparison: Extract<ComparisonView, { kind: 'named' }>): boolean {
  return comparison.commits.state !== 'pending' || comparison.result.state !== 'blocked'
}

/// The sections of a pull request's page that shows `comparison`, in page order.
export function sectionsOf(comparison: ComparisonView | null): readonly SectionName[] {
  if (comparison === null || comparison.kind === 'unnamed') return ['pushes']
  return listsCommits(comparison) ? ['pushes', 'commits', 'files'] : ['pushes', 'files']
}
