import { describe, expect, it } from 'vitest'
import { commitSha, objectId } from './ids.ts'

describe('commitSha and objectId', () => {
  it('accept exactly 40 hex digits, lowercased, and refuse anything else', () => {
    const hex = '0123456789abcdef0123456789abcdef01234567'
    expect(commitSha(hex)).toBe(hex)
    expect(commitSha(hex.toUpperCase())).toBe(hex)
    expect(objectId(hex.toUpperCase())).toBe(hex)
    const others = ['', hex.slice(1), `${hex}0`, hex.replace('0', 'g'), ` ${hex}`, `${hex}\n`, `${hex.slice(0, 20)}\n${hex.slice(21)}`, 'none', 'HEAD', `${hex.slice(0, 39)}"`]
    for (const text of others) {
      expect(commitSha(text)).toBeNull()
      expect(objectId(text)).toBeNull()
    }
  })
})
