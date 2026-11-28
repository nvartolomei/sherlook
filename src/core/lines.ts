/// Cuts text after each "\n". A last piece without "\n" is a line of its own,
/// so a missing final newline is a property of the last line. "\r" is content.
/// The empty text has no lines. Joining the result gives the text back.
export function splitLines(text: string): string[] {
  const lines: string[] = []
  let start = 0
  while (start < text.length) {
    const newline = text.indexOf('\n', start)
    const end = newline === -1 ? text.length : newline + 1
    lines.push(text.slice(start, end))
    start = end
  }
  return lines
}

/// A line without its terminator: one trailing "\r\n", "\n" or "\r" removed.
export function withoutEnding(line: string): string {
  if (line.endsWith('\r\n')) return line.slice(0, -2)
  if (line.endsWith('\n') || line.endsWith('\r')) return line.slice(0, -1)
  return line
}
