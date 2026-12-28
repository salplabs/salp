import { type Text, type LineEnding } from '@salpland/code-editor/document'

/** Text inside of the editor only has `\n`, so files keep their line ending beside it. */
export function readSource(source: string): { normalized: string; ending: LineEnding } {
  if (!source.includes('\r')) return { normalized: source, ending: '\n' }
  return {
    normalized: source.replace(/\r\n?/g, '\n'),
    ending: source.includes('\r\n') ? '\r\n' : '\n'
  }
}

/**
 * One version of a file. The whole file as a string is only put together when someone asks for it,
 * because that takes time and memory that grow with the file.
 */
export class SourceText {
  constructor(
    readonly text: Text,
    readonly ending: LineEnding,
    private source?: string
  ) {}

  /** The same characters, read by the lexer of another language. */
  withText(text: Text): SourceText {
    return new SourceText(text, this.ending, this.source)
  }

  toString(): string {
    if (this.source === undefined) {
      const text = this.text.toString()
      this.source = this.ending === '\n' ? text : text.replaceAll('\n', this.ending)
    }
    return this.source
  }
}
