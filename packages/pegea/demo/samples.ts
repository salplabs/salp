import { appendText } from '../src/files/files'
import type { EditorDocument } from '../src/index'

const entry = (index: number) =>
  `  "minecraft:thing_${index}": { "value": ${index}, "name": "entry ${index}", "on": true },`

const PART = 1 << 20

export interface Sample {
  readonly name: string
  readonly size: number
  readonly singleLine?: boolean
}

export const SAMPLES: Record<string, Sample> = {
  small: { name: 'Small, 12 KB', size: 12_000 },
  '1mb': { name: '1 MB', size: PART },
  '100mb': { name: '100 MB', size: 100 * PART },
  '1gb': { name: '1 GB (needs 1.2 GB of memory)', size: 1024 * PART },
  line: { name: 'One line of 100 MB', size: 100 * PART, singleLine: true }
}

const HEAD = `// A sample. Type /* in the line below: everything after it turns into a comment.
{
  // Characters of other widths: 日本語, emoji 👩‍👩‍👧 and tabs.
  "text": "日本語 👩‍👩‍👧 é",
\t"tab":\t"after a tab",
`

/** Generates a sample part by part, like a file that is loading. */
export async function loadSample(
  { size, singleLine }: Sample,
  document: EditorDocument,
  signal: AbortSignal,
  onProgress: (loaded: number, total: number) => void
): Promise<void> {
  let index = 0
  document.expectedLength = size
  if (!singleLine) appendText(document, HEAD)
  while (document.text.length < size) {
    const lines: string[] = []
    for (let length = 0; length < Math.min(PART, size - document.text.length);) {
      const line = entry(index++)
      lines.push(line)
      length += line.length + 1
    }
    // The empty line ends the last one. Appending to the joined string would keep both in memory.
    lines.push('')
    appendText(document, lines.join(singleLine ? ' ' : '\n'))
    onProgress(document.text.length, size)
    await new Promise(resolve => setTimeout(resolve))
    signal.throwIfAborted()
  }
  if (!singleLine) appendText(document, '  "end": true\n}\n')
}
