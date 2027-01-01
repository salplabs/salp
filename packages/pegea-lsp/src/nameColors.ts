import { MarkSet, type ChangeRange, type Text } from '@salplabs/pegea/document'

/**
 * Colors of names, whose values are token roles. Letters, digits and the like that are typed at the
 * end of a name belong to it, and get its color before the server says so.
 */
export class NameColors extends MarkSet {
  override apply(changes: readonly ChangeRange[], after?: Text): void {
    let shift = 0
    this.grows = changes.every(({ from, to, insert }) => {
      const start = from + shift
      shift += insert.length - (to - from)
      return /^[\w$\x80-\uffff]+$/.test(after!.slice(Math.max(0, start - 1), start + insert.length))
    })
    super.apply(changes)
  }
}
