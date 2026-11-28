import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { canHash, gitBlobId, textOf } from './hash.ts'

const gitBlobIdOfText = (text: string) => gitBlobId(new TextEncoder().encode(text))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('git blob ids', () => {
  test('the ids git gives well-known contents', async () => {
    // `git hash-object` of an empty file, of "hello\n" and of "hello world\n".
    expect(await gitBlobIdOfText('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391')
    expect(await gitBlobIdOfText('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a')
    expect(await gitBlobIdOfText('hello world\n')).toBe('3b18e512dba79e4c8300dd08aeb37f8e728b8dad')
  })

  test('for any bytes, the id is SHA-1 of "blob <length>\\0" and the bytes; fails if the length is counted in characters or a byte is dropped', async () => {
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
    expect(await gitBlobIdOfText(text)).toBe(createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex'))
  })

  test('without crypto.subtle there is no id, so nothing can be taken for verified', async () => {
    expect(canHash()).toBe(true)
    vi.stubGlobal('crypto', {})
    expect(canHash()).toBe(false)
    expect(await gitBlobIdOfText('hello\n')).toBeNull()
    vi.stubGlobal('crypto', undefined)
    expect(await gitBlobId(new Uint8Array(3))).toBeNull()
  })
})

describe('text or binary', () => {
  test('valid UTF-8 with no NUL in its first 8,000 bytes is text, byte-order mark and line endings kept', () => {
    const encode = (text: string) => new TextEncoder().encode(text)
    for (const text of ['', 'plain\n', '﻿marked\r\n', 'no newline', 'naïve 日本語 \u{1f600}\n']) {
      expect(textOf(encode(text))).toBe(text)
    }
    const lateNul = new Uint8Array(9000).fill(0x61)
    lateNul[8500] = 0
    expect(textOf(lateNul)).toHaveLength(9000)
  })

  test('a NUL in the first 8,000 bytes, and bytes that are not UTF-8, are not text', () => {
    const earlyNul = new Uint8Array(9000).fill(0x61)
    earlyNul[7999] = 0
    expect(textOf(earlyNul)).toBeNull()
    expect(textOf(Uint8Array.from([0x63, 0x61, 0x66, 0xe9]))).toBeNull()
    expect(textOf(Uint8Array.from([0xff, 0xfe, 0x61, 0x00]))).toBeNull()
    expect(textOf(Uint8Array.from([0xed, 0xa0, 0x80]))).toBeNull()
  })
})
