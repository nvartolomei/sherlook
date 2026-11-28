import type { CommitSha, ObjectId } from './types.ts'

const HEX_40 = /^[0-9a-f]{40}$/i

function hex40(text: string): string | null {
  return HEX_40.test(text) ? text.toLowerCase() : null
}

/// A commit id from text that came from outside: 40 hex digits, lowercased. Null for anything else.
export function commitSha(text: string): CommitSha | null {
  return hex40(text) as CommitSha | null
}

/// The id of a blob, a tree or a submodule's commit: 40 hex digits, lowercased. Null for anything else.
export function objectId(text: string): ObjectId | null {
  return hex40(text) as ObjectId | null
}
