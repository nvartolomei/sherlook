/// Readers for values that come from outside: a GitHub response or a cache
/// entry. Each returns the value at the type it names or throws 'malformed',
/// so nothing of an unexpected shape is read as empty, absent or zero.

import type { CommitSha, Core, ObjectId } from '../core/types.ts'
import { GitHubError } from './errors.ts'
import type { EpochMs } from './types.ts'

/// The core's id validators, as the client receives them.
export type Ids = Pick<Core, 'commitSha' | 'objectId'>

export function malformed(): GitHubError {
  return new GitHubError({ kind: 'malformed' })
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed()
  return value as Record<string, unknown>
}

export function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw malformed()
  return value
}

export function string(value: unknown): string {
  if (typeof value !== 'string') throw malformed()
  return value
}

export function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw malformed()
  return value
}

/// A non-negative integer.
export function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw malformed()
  return value
}

export function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw malformed()
  return value
}

/// An ISO 8601 timestamp, as milliseconds since the epoch.
export function time(value: unknown): EpochMs {
  const at = Date.parse(string(value))
  if (!Number.isFinite(at)) throw malformed()
  return at
}

export function commitSha(ids: Ids, value: unknown): CommitSha {
  const sha = ids.commitSha(string(value))
  if (sha === null) throw malformed()
  return sha
}

export function objectId(ids: Ids, value: unknown): ObjectId {
  const oid = ids.objectId(string(value))
  if (oid === null) throw malformed()
  return oid
}

/// `read(value)`, or null for null.
export function nullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value)
}

/// `read(value)`, or null for a field that is null or not there.
export function optional<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null || value === undefined ? null : read(value)
}

/// One of `values`.
export function oneOf<const T extends string>(value: unknown, values: readonly T[]): T {
  const found = values.find((candidate) => candidate === value)
  if (found === undefined) throw malformed()
  return found
}
