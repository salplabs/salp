import type { EditorDocument } from '../model/document'
import { startsPair } from '../text/columns'
import type { Text } from '../text/text'

/** Small enough that taking in one part never delays a frame. */
const READ_SIZE = 1 << 20

export type LineEnding = '\n' | '\r\n'

export interface LoadOptions {
  readonly signal?: AbortSignal
  onProgress?(loaded: number, total: number): void
}

/**
 * Appends a file to a document part by part. The start of the file can be read and edited while
 * the rest arrives. Returns the line ending to save the file with.
 */
export async function loadFile(
  file: Blob,
  document: EditorDocument,
  { signal, onProgress }: LoadOptions = {}
): Promise<LineEnding> {
  const decoder = new TextDecoder()
  let ending: LineEnding | undefined
  let heldReturn = ''
  const read = (offset: number) => file.slice(offset, offset + READ_SIZE).arrayBuffer()
  // The next part is read while this one is taken in.
  let next = read(0)
  document.expectedLength = file.size
  for (let offset = 0; offset < file.size; offset += READ_SIZE) {
    const bytes = await next
    signal?.throwIfAborted()
    const isLast = offset + READ_SIZE >= file.size
    if (!isLast) {
      next = read(offset + READ_SIZE)
      // If loading stops first, nobody is left to handle a failed read.
      next.catch(() => {})
    }
    let part = heldReturn + decoder.decode(bytes, { stream: !isLast })
    // The two characters of a line ending can arrive in different parts.
    heldReturn = !isLast && part.endsWith('\r') ? '\r' : ''
    if (heldReturn) part = part.slice(0, -1)
    if (!ending && part.includes('\n')) ending = part.includes('\r\n') ? '\r\n' : '\n'
    if (part.includes('\r')) part = part.replace(/\r\n?/g, '\n')
    appendText(document, part)
    onProgress?.(Math.min(file.size, offset + READ_SIZE), file.size)
  }
  document.expectedLength = 0
  return ending ?? '\n'
}

export function appendText(document: EditorDocument, part: string): void {
  const end = document.text.length
  document.edit({
    changes: [{ from: end, to: end, insert: document.text.create(part) }],
    history: false
  })
}

/** The document as a file, without joining it into one string. */
export function toBlob(text: Text, ending: LineEnding = '\n'): Blob {
  const parts: string[] = []
  let high = ''
  for (const chunk of text.chunks()) {
    // Blob encodes each part separately, even when a character spans two chunks.
    const part = high + (ending === '\n' ? chunk : chunk.replaceAll('\n', ending))
    high = startsPair(part, part.length - 1) ? part.slice(-1) : ''
    parts.push(high ? part.slice(0, -1) : part)
  }
  if (high) parts.push(high)
  return new Blob(parts, { type: 'text/plain' })
}
