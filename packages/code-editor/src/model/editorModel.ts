import { plainText, type Language } from '../language/language'
import { Text } from '../text/text'
import { applyChanges, invertChanges, mapPosition, sortChanges, type Changes } from './changes'
import { createSelection, sameSelection, singleSelection, type Selection } from './selection'

/** Typing pauses longer than this start a new undo step. */
const UNDO_GROUP_MS = 600

export interface Update {
  readonly before: Text
  readonly after: Text
  readonly changes: Changes
}

export interface Edit {
  readonly changes: Changes
  /** Positions in the new text. Without it, the selection moves with the text around it. */
  readonly selection?: Selection
  /** Consecutive edits of one kind form a single undo step. */
  readonly group?: string
  /** Text that arrives from outside, such as a loading file, is not an undo step. */
  readonly history?: boolean
}

interface HistoryStep {
  /** Changes that revert the step, one entry per edit, in the order of the edits. */
  readonly inverse: Changes[]
  readonly selection: Selection
  readonly group?: string
  time: number
}

/** The text, selection and undo history of one document, without any view. */
export class EditorModel {
  private currentText: Text
  private currentSelection = singleSelection(0)
  private undoSteps: HistoryStep[] = []
  private redoSteps: HistoryStep[] = []
  /**
   * Length that the text will have once it is loaded, or 0. Views reserve room for its line
   * numbers, so lines do not shift while a file grows.
   */
  expectedLength = 0
  private readonly listeners = new Set<(update: Update) => void>()

  constructor(
    text = '',
    readonly language: Language = plainText,
    private readonly now: () => number = () => performance.now()
  ) {
    this.currentText = Text.of(text, language.scan)
  }

  get text(): Text {
    return this.currentText
  }

  get selection(): Selection {
    return this.currentSelection
  }

  /** Listeners run synchronously, after the text and selection have changed. */
  subscribe(listener: (update: Update) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  edit({ changes, selection, group, history = true }: Edit): void {
    const sorted = sortChanges(changes)
    if (history && sorted.length) this.record(sorted, group)
    this.commit(sorted, selection)
  }

  select(selection: Selection): void {
    if (sameSelection(selection, this.currentSelection)) return
    // Moving the caret ends the undo step that typing was extending.
    const last = this.undoSteps.at(-1)
    if (last) last.time = -Infinity
    this.commit([], selection)
  }

  undo(): boolean {
    return this.restore(this.undoSteps, this.redoSteps)
  }

  redo(): boolean {
    return this.restore(this.redoSteps, this.undoSteps)
  }

  private record(changes: Changes, group: string | undefined): void {
    this.redoSteps = []
    const time = this.now()
    const inverse = invertChanges(this.currentText, changes)
    const last = this.undoSteps.at(-1)
    if (last && group && last.group === group && time - last.time < UNDO_GROUP_MS) {
      const previous = last.inverse.at(-1)!
      const [typed] = inverse
      const [earlier] = previous
      // Text typed in a row reverts as one deletion, however long it gets.
      if (
        inverse.length === 1 &&
        previous.length === 1 &&
        !typed!.insert.length &&
        !earlier!.insert.length &&
        typed!.from === earlier!.to
      )
        last.inverse[last.inverse.length - 1] = [
          { from: earlier!.from, to: typed!.to, insert: typed!.insert }
        ]
      else last.inverse.push(inverse)
      last.time = time
    } else
      this.undoSteps.push({ inverse: [inverse], selection: this.currentSelection, group, time })
  }

  private restore(from: HistoryStep[], to: HistoryStep[]): boolean {
    const step = from.pop()
    if (!step) return false
    const selection = this.currentSelection
    const inverse: Changes[] = []
    for (let index = step.inverse.length - 1; index >= 0; index--) {
      const changes = step.inverse[index]!
      inverse.push(invertChanges(this.currentText, changes))
      this.commit(changes, index === 0 ? step.selection : undefined)
    }
    to.push({ inverse, selection, time: -Infinity })
    return true
  }

  private commit(changes: Changes, selection?: Selection): void {
    const before = this.currentText
    this.currentText = applyChanges(before, changes)
    const { ranges, main } = this.currentSelection
    this.currentSelection =
      selection ??
      (changes.length
        ? createSelection(
            ranges.map(({ anchor, head }) => ({
              anchor: mapPosition(anchor, changes, -1),
              head: mapPosition(head, changes, -1)
            })),
            main
          )
        : this.currentSelection)
    const update = { before, after: this.currentText, changes }
    for (const listener of this.listeners) listener(update)
  }
}
