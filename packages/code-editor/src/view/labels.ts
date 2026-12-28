import { MarkSet } from '../marks/markSet'
import { columnAt } from '../text/columns'

/** Text inside a row that is not part of the document, such as a parameter name or a color. */
export interface Label {
  readonly text: string
  /** Fills the label with a CSS color. */
  readonly swatch?: string
  readonly title?: string
  onClick?(position: number): void
}

/** Labels that move with the text. Each stands in front of the character at its position. */
export class LabelSet extends MarkSet {
  labels: readonly Label[] = []

  setLabels(positions: ArrayLike<number>, labels: readonly Label[]): void {
    this.labels = labels
    this.set(
      positions,
      positions,
      Int32Array.from(labels, (_, index) => index)
    )
  }
}

export const labelColumns = (label: Label): number => columnAt(label.text, label.text.length, 1)
