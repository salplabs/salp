import { plainText, type Language } from '../language/language'
import { Text } from '../text/text'
import { addInverse, invertChanges, sortChanges, type Changes } from './changes'
import { mapSelection, type Selection } from './selection'

/** Typing pauses longer than this start a new undo step. */
const UNDO_GROUP_MS = 600

export interface Update {
  readonly before: Text
  readonly after: Text
  readonly changes: Changes
}

export interface DocumentEdit {
  readonly changes: Changes
  /** Where the carets were before, for undoing. */
  readonly selection?: Selection
  /**
   * Consecutive edits of one kind form a single undo step: those with the same name if they follow
   * each other quickly, and those with the same symbol however long they take.
   */
  readonly group?: string | symbol
  /** Text that arrives from outside, such as a loading file, is not an undo step. */
  readonly history?: boolean
}

/** Undoes edits. An application whose files have more than one editor can bring its own. */
export interface History {
  /** Runs before the edit. */
  record(document: EditorDocument, edit: DocumentEdit): void
  /** Moves existing steps past an edit that has no undo step of its own. */
  rebase?(changes: Changes): void
  /** Both return the selection to restore, or null if there was nothing to do. */
  undo(document: EditorDocument, selection: Selection): Selection | null
  redo(document: EditorDocument, selection: Selection): Selection | null
  /** Ends the step that typing was extending. */
  close(): void
}

/** Moves with the text, such as a set of marks. */
export interface Follower {
  apply(changes: Changes, after: Text, before: Text): void
}

/** The text of one file, shared by everything that shows or examines it. */
export class EditorDocument {
  #currentText: Text
  #currentLanguage: Language
  readonly #listeners = new Set<(update: Update) => void>()
  /** Every set of marks and other follower, and how many asked to have it moved. */
  readonly #followers = new Map<Follower, number>()
  /** Goes up with every change of the text. Answers about an older version can be out of place. */
  version = 0
  /** Lets the application refuse edits, for example while it replaces the text itself. */
  canEdit: () => boolean = () => true
  /**
   * Length that the text will have once it is loaded, or 0. Views reserve room for its line
   * numbers, so lines do not shift while a file grows.
   */
  expectedLength = 0
  /**
   * What somebody has made of the text, for all others that have this document. Unused in here, so
   * it is only a type and adds nothing to the editor.
   */
  declare structure: unknown

  constructor(
    text: string | Text = '',
    language: Language = plainText,
    readonly history: History = new UndoHistory()
  ) {
    this.#currentLanguage = language
    this.#currentText = typeof text === 'string' ? Text.of(text, language) : text.rescan(language)
  }

  get text(): Text {
    return this.#currentText
  }

  get language(): Language {
    return this.#currentLanguage
  }

  /** Languages may load after the text. Listeners get an update without changes. */
  set language(language: Language) {
    if (language === this.#currentLanguage) return
    this.#currentLanguage = language
    const before = this.#currentText
    this.#currentText = before.rescan(language)
    this.#notify({ before, after: this.#currentText, changes: [] })
  }

  /** Listeners run synchronously, after the text and all its followers have changed. */
  subscribe(listener: (update: Update) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Moves a follower with the text from now on, until the returned function is called. */
  track(follower: Follower): () => void {
    this.#followers.set(follower, (this.#followers.get(follower) ?? 0) + 1)
    let isTracked = true
    return () => {
      if (!isTracked) return
      isTracked = false
      const others = this.#followers.get(follower)! - 1
      if (others) this.#followers.set(follower, others)
      else this.#followers.delete(follower)
    }
  }

  /** Returns false if the application refuses edits at the moment. */
  edit(edit: DocumentEdit): boolean {
    if (!this.canEdit()) return false
    if (!edit.changes.length) return true
    const changes = sortChanges(edit.changes)
    if (edit.history !== false)
      this.history.record(this, changes === edit.changes ? edit : { ...edit, changes })
    else if (changes[0]!.from < this.text.length) this.history.rebase?.(changes)
    this.apply(changes)
    return true
  }

  /** Changes the text without an undo step. The changes have to be sorted. */
  apply(changes: Changes): void {
    if (!changes.length) return
    const before = this.#currentText
    this.#currentText = before.edit(changes)
    this.version++
    this.#followers.forEach((_, follower) => follower.apply(changes, this.#currentText, before))
    this.#notify({ before, after: this.#currentText, changes })
  }

  #notify(update: Update): void {
    // Unlike an iterator, this makes no object for each listener.
    this.#listeners.forEach(listener => listener(update))
  }
}

interface HistoryStep {
  /** Changes that revert the step, one entry per edit, in the order of the edits. */
  readonly inverse: Changes[]
  selection?: Selection
  group?: string | symbol
  time: number
}

export class UndoHistory implements History {
  #undoSteps: HistoryStep[] = []
  #redoSteps: HistoryStep[] = []

  constructor(private readonly now: () => number = () => performance.now()) {}

  record({ text }: EditorDocument, { changes, selection, group }: DocumentEdit): void {
    if (this.#redoSteps.length) this.#redoSteps.length = 0
    const time = this.now()
    const inverse = invertChanges(text, changes)
    const last = this.#undoSteps.at(-1)
    if (
      last &&
      group &&
      last.group === group &&
      (typeof group === 'symbol' || time - last.time < UNDO_GROUP_MS)
    ) {
      addInverse(last.inverse, inverse)
      last.time = time
    } else this.#undoSteps.push({ inverse: [inverse], selection, group, time })
  }

  rebase(changes: Changes): void {
    this.close()
    rebaseSteps(this.#undoSteps, changes)
    rebaseSteps(this.#redoSteps, changes)
  }

  undo(document: EditorDocument, selection: Selection): Selection | null {
    return restore(document, selection, this.#undoSteps, this.#redoSteps)
  }

  redo(document: EditorDocument, selection: Selection): Selection | null {
    return restore(document, selection, this.#redoSteps, this.#undoSteps)
  }

  close(): void {
    const last = this.#undoSteps.at(-1)
    if (last) last.group = undefined
  }
}

/** The outside edit also has to move as each step takes us to an earlier or later text. */
function rebaseSteps(steps: HistoryStep[], outside: Changes): void {
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!
    for (let j = step.inverse.length - 1; j >= 0; j--) {
      const inverse = step.inverse[j]!
      const moved = movePast(inverse, outside, false)
      if (!moved) {
        // Going any further could undo somebody else's text.
        steps.splice(0, i + 1)
        return
      }
      step.inverse[j] = moved
      outside = movePast(outside, inverse, true)!
    }
    if (step.selection) step.selection = mapSelection(step.selection, outside)
  }
}

/** Move two disjoint edits past one another. At a shared insertion point undo goes first. */
function movePast(changes: Changes, other: Changes, after: boolean): Changes | null {
  let index = 0,
    shift = 0
  const moved = []
  for (const { from, to, insert } of changes) {
    for (; index < other.length; index++) {
      const change = other[index]!
      if (change.to > from || (!after && from === to && change.from === from)) {
        if (change.from < to) return null
        break
      }
      shift += change.insert.length - (change.to - change.from)
    }
    moved.push({ from: from + shift, to: to + shift, insert })
  }
  return moved
}

function restore(
  document: EditorDocument,
  selection: Selection,
  from: HistoryStep[],
  to: HistoryStep[]
): Selection | null {
  const step = from.pop()
  if (!step) return null
  const inverse: Changes[] = []
  for (let index = step.inverse.length - 1; index >= 0; index--) {
    const changes = step.inverse[index]!
    inverse.push(invertChanges(document.text, changes))
    document.apply(changes)
  }
  to.push({ inverse, selection, time: -Infinity })
  return step.selection ?? selection
}
