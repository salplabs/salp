import type { Source } from './tape'

const isSpace = (code: number) =>
  code <= 32 ? code === 32 || code === 10 || code === 13 || code === 9 : code === 0xfeff

/** Reads a text in pieces, because an edit rarely needs more than the first one. */
export class Reader {
  private piece = ''
  private base = 0
  private end = 0
  private text: Source | undefined

  /** From a position on, with everything up to another one at once. */
  open(text: Source, from: number, to = from): void {
    this.text = text
    this.base = from
    this.end = to
    this.piece = text.slice(from, to)
  }

  /** The character that {@link pastSpace} has stopped at, or -1 behind the end. */
  code = 0

  /** The first position from here on without white space. */
  pastSpace(position: number): number {
    for (;;) {
      const { piece } = this
      const { length } = piece
      let at = position - this.base
      while (at < length) {
        // Mostly the indentation of a line.
        const code = piece.charCodeAt(at)
        if (code !== 32 && !isSpace(code)) {
          this.code = code
          return at + this.base
        }
        at++
      }
      position = at + this.base
      if (this.at(position) < 0) {
        this.code = -1
        return position
      }
    }
  }

  /** The first position from here on that ends a string or is special in it. */
  pastLetters(position: number): number {
    for (;;) {
      const { piece } = this
      const { length } = piece
      let at = position - this.base
      while (at < length) {
        const code = piece.charCodeAt(at)
        if (code === 34 || code === 92 || code < 32) break
        at++
      }
      position = at + this.base
      if (at < length || this.at(position) < 0) return position
    }
  }

  /** The character at a position, or -1 behind the end. Never goes back before where it was opened. */
  at(position: number): number {
    if (position >= this.end && !this.extend(position)) return -1
    return this.piece.charCodeAt(position - this.base)
  }

  /** Where the next `text` starts, or the end of everything. */
  find(text: string, position: number): number {
    for (;;) {
      const at = this.piece.indexOf(text, position - this.base)
      if (at >= 0) return at + this.base
      if (!this.extend(this.end)) return this.end
    }
  }

  private extend(position: number): boolean {
    const text = this.text!
    if (position >= text.length) return false
    const end = Math.min(
      text.length,
      Math.max(position + 1, this.end + Math.max(256, this.piece.length))
    )
    this.piece += text.slice(this.end, end)
    this.end = end
    return true
  }

  /** Lets go of the text, which can be a large one. */
  close(): void {
    this.piece = ''
    this.end = 0
    this.text = undefined
  }

  /** Whether a quoted text without anything special in it starts at a position. */
  hasQuoted(text: string, position: number): boolean {
    const { piece } = this
    const at = position - this.base
    // Behind the end of the piece it is not found, and is read the longer way.
    return (
      piece.charCodeAt(at + text.length + 1) === 34 &&
      piece.charCodeAt(at) === 34 &&
      piece.startsWith(text, at + 1)
    )
  }

  slice(from: number, to: number): string {
    if (to > this.end) this.extend(to - 1)
    return this.piece.slice(from - this.base, to - this.base)
  }
}
