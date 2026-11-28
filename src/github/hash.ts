function subtleCrypto(): SubtleCrypto | undefined {
  // Outside a secure context `crypto.subtle` is not there.
  return (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle
}

/// Whether blob ids can be computed here. Without it no text can be verified.
export function canHash(): boolean {
  return subtleCrypto() !== undefined
}

/// The id git gives a blob with these bytes: SHA-1 of "blob <length>\0"
/// followed by the bytes, as 40 lowercase hex digits. Null when SHA-1 is not
/// available.
export async function gitBlobId(bytes: Uint8Array): Promise<string | null> {
  const subtle = subtleCrypto()
  if (subtle === undefined) return null
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`)
  const object = new Uint8Array(header.length + bytes.length)
  object.set(header)
  object.set(bytes, header.length)
  let digest: ArrayBuffer
  try {
    digest = await subtle.digest('SHA-1', object)
  } catch {
    return null
  }
  let hex = ''
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/// The text of bytes that git and a strict decoder both take for text: no NUL
/// in the first 8,000 bytes, and valid UTF-8. A byte-order mark stays in the
/// text. Null for anything else.
export function textOf(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, 8000).includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}
