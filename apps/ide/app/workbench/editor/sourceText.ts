import { type Text, type LineEnding } from '@salpland/pegea/document'
import type { DraftSource, TextSplice, TextVersion } from '@salpland/ide-runtime/protocol'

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
export class SourceText implements TextVersion {
  /** Whether every line ends with `ending`, which a file does not have to do. */
  private isEven: boolean | undefined

  constructor(
    readonly text: Text,
    readonly ending: LineEnding,
    private source?: string
  ) {
    if (source === undefined) this.isEven = true
  }

  /** The same characters, read by the lexer of another language. */
  withText(text: Text): SourceText {
    return new SourceText(text, this.ending, this.source)
  }

  since(earlier: DraftSource): TextSplice | undefined {
    if (!(earlier instanceof SourceText) || earlier.ending !== this.ending) return undefined
    if (!this.hasEvenLines() || !earlier.hasEvenLines()) return undefined
    const { text } = this
    const old = earlier.text
    const shorter = Math.min(text.length, old.length)
    const from = text.common(0, old, 0, shorter)
    const behind = text.common(text.length, old, old.length, shorter - from, true)
    const to = old.length - behind
    const insert = text.slice(from, text.length - behind)
    if (this.ending === '\n') return { from, to, insert }
    // Every line before a position has one more character in the file.
    return {
      from: from + old.lineAt(from),
      to: to + old.lineAt(to),
      insert: insert.replaceAll('\n', this.ending)
    }
  }

  private hasEvenLines(): boolean {
    const { source, text, ending } = this
    return (this.isEven ??=
      ending === '\n'
        ? !source!.includes('\r')
        : source!.length === text.length + (text.lines - 1) * (ending.length - 1))
  }

  toString(): string {
    if (this.source === undefined) {
      const text = this.text.toString()
      this.source = this.ending === '\n' ? text : text.replaceAll('\n', this.ending)
    }
    return this.source
  }
}
