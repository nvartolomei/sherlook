import { describe, expect, it } from 'vitest'
import { commitSha, objectId } from './ids.ts'

describe('commitSha and objectId', () => {
  const hex = '0123456789abcdef0123456789abcdef01234567'

  it('accept 40 hex digits and answer in lowercase', () => {
    expect(commitSha(hex)).toBe(hex)
    expect(commitSha(hex.toUpperCase())).toBe(hex)
    expect(objectId(hex.toUpperCase())).toBe(hex)
  })

  it('refuse anything else; falsified by a non-null answer for text that is not exactly a SHA', () => {
    const others = ['', hex.slice(1), `${hex}0`, hex.replace('0', 'g'), ` ${hex}`, `${hex}\n`, `${hex.slice(0, 20)}\n${hex.slice(21)}`, 'none', 'HEAD', `${hex.slice(0, 39)}"`]
    for (const text of others) {
      expect(commitSha(text)).toBeNull()
      expect(objectId(text)).toBeNull()
    }
  })
})
