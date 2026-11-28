import { createHash } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { gitBlobId, textOf } from './hash.ts'

const encode = (text: string) => new TextEncoder().encode(text)

test('a git blob id is the one git gives known contents, and for any bytes SHA-1 of "blob <length>\\0" and the bytes; fails if the length is counted in characters or a byte is dropped', async () => {
  // `git hash-object` of an empty file, of "hello\n" and of "hello world\n".
  expect(await gitBlobId(encode(''))).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
  expect(await gitBlobId(encode('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
  expect(await gitBlobId(encode('hello world\n'))).toBe('3b18e512dba79e4c8300dd08aeb37f8e728b8dad')

  let seed = 11
  const random = (bound: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed % bound
  }
  for (let round = 0; round < 200; round++) {
    const bytes = Uint8Array.from({ length: random(300) }, () => random(256))
    const reference = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    expect(await gitBlobId(bytes)).toBe(reference)
    // A view into a larger buffer hashes as its own bytes.
    const padded = new Uint8Array(bytes.length + 7)
    padded.set(bytes, 3)
    expect(await gitBlobId(padded.subarray(3, 3 + bytes.length))).toBe(reference)
  }
  const text = 'naïve café 日本語 \u{1f600}\r\n﻿'
  expect(await gitBlobId(encode(text))).toBe(createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex'))
})

describe('text or binary', () => {
  test('valid UTF-8 with no NUL in its first 8,000 bytes is text, byte-order mark and line endings kept; anything else is not text', () => {
    const nulAt = (at: number) => {
      const bytes = new Uint8Array(9000).fill(0x61)
      bytes[at] = 0
      return bytes
    }
    const rows: [Uint8Array, string | null][] = [
      ...['', 'plain\n', '﻿marked\r\n', 'no newline', 'naïve 日本語 \u{1f600}\n'].map((text): [Uint8Array, string] => [encode(text), text]),
      [nulAt(8500), `${'a'.repeat(8500)}\0${'a'.repeat(499)}`],
      [nulAt(7999), null],
      [Uint8Array.from([0x63, 0x61, 0x66, 0xe9]), null], // Latin-1
      [Uint8Array.from([0xff, 0xfe, 0x61, 0x00]), null], // UTF-16
      [Uint8Array.from([0xed, 0xa0, 0x80]), null], // a lone surrogate
    ]
    for (const [index, [bytes, text]] of rows.entries()) expect(textOf(bytes), `row ${index}`).toBe(text)
  })
})
