import type { EditorDocument, Text, LineEnding } from '@salplabs/pegea/document'
import type { DraftSource, TextSplice, TextVersion } from '@salplabs/ide-runtime/protocol'

/** Returns the text with the line endings of the file. The editor itself uses LF. */
export function readTextDocument(_document: EditorDocument, source: SourceText): string {
  return source.toString()
}

/** Text inside of the editor only has `\n`, so files keep their line ending beside it. */
export function readSource(source: string): { normalized: string; ending: LineEnding } {
  if (!source.includes('\r')) return { normalized: source, ending: '\n' }
  return {
    normalized: source.replace(/\r\n?/g, '\n'),
    ending: source.includes('\r\n') ? '\r\n' : '\n'
  }
}

/** `from` to `to` of an earlier text became `from` to `end`. */
export interface SourceChange {
  readonly from: number
  readonly to: number
  readonly end: number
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

  /**
   * The characters of `text` that an earlier version does not have, and what they replace there. Not
   * known if either version has lines that end differently.
   */
  changeSince(earlier: unknown): SourceChange | undefined {
    if (!(earlier instanceof SourceText) || earlier.ending !== this.ending) return undefined
    if (!this.hasEvenLines() || !earlier.hasEvenLines()) return undefined
    const { text } = this
    const old = earlier.text
    const shorter = Math.min(text.length, old.length)
    const from = text.common(0, old, 0, shorter)
    const behind = text.common(text.length, old, old.length, shorter - from, true)
    return { from, to: old.length - behind, end: text.length - behind }
  }

  since(earlier: DraftSource): TextSplice | undefined {
    const change = this.changeSince(earlier)
    if (!change) return undefined
    const { from, to, end } = change
    const insert = this.slice(from, end)
    if (this.ending === '\n') return { from, to, insert }
    // Every line before a position has one more character in the file.
    const old = (earlier as SourceText).text
    return { from: from + old.lineAt(from), to: to + old.lineAt(to), insert }
  }

  /** What the file has for a part of `text`. Every line has to end with `ending`. */
  slice(from: number, to: number): string {
    const part = this.text.slice(from, to)
    return this.ending === '\n' ? part : part.replaceAll('\n', this.ending)
  }

  hasEvenLines(): boolean {
    const { source, text, ending } = this
    return (this.isEven ??=
      ending === '\n'
        ? !source!.includes('\r')
        : source!.length === text.length + (text.lines - 1) * (ending.length - 1))
  }

  toString(): string {
    if (this.source === undefined) {
      this.source = this.slice(0, this.text.length)
    }
    return this.source
  }

  /** A file written as JSON, such as the backup of unsaved work, holds the text itself. */
  toJSON(): string {
    return this.toString()
  }
}

/** The text of a file for whoever stores it in parts, without joining it where that can be. */
export function storableSource(snapshot: {
  readonly source: string
  readonly version?: unknown
}): string | SourceText {
  const { version } = snapshot
  return version instanceof SourceText && version.hasEvenLines() ? version : snapshot.source
}
