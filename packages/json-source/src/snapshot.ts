import { Strings } from '@salpland/columns'
import type { EditorDocument } from '@salpland/pegea/document'
import { commaAfter } from './edits'
import { SharedTape, type TextEdit } from './sharedTape'
import { ARRAY, NONE, OBJECT, Tape, type Source } from './tape'

/** So many names that no entry has any more are not worth a new tape. */
const MOST_NAMES = 1024

/**
 * The value of a whole file. After an edit, only what changed and everything around it is new, so
 * readers can skip what is still the same object.
 */
export class Snapshot {
  private value: unknown
  /** What is new since the value was read: some members of a container, or all without one. */
  private container = NONE
  private first = 0
  private end = 0
  private isOneValue = false
  private isOutdated = true
  /** Whether a list or object ends with a comma, once somebody has asked. */
  private isLoose: boolean | undefined

  constructor(private readonly tape: Tape<Source>) {}

  /** Adds what the last update of the tape changed. */
  outdate(): void {
    const { tape } = this
    let { container, first, end, isOneValue } = tape.damage
    if (this.isOutdated) {
      if (this.container === NONE) return
      if (container !== NONE) {
        const { grown } = tape.damage
        const oldEnd = end - grown
        let around = this.container
        // Otherwise it was inside of what has been replaced now.
        if (around < first || around >= oldEnd) {
          // Where the old places are now. Those that were replaced are part of what is new.
          const place = (at: number, inside: number) =>
            at >= oldEnd ? at + grown : at > first ? inside : at
          let from = place(this.first, first)
          let to = place(this.end, end)
          let isOne = this.isOneValue
          if (around >= oldEnd) around += grown
          // Both as members of the smallest container around them.
          while (around !== container)
            if (around > container) {
              from = around
              to = tape.after(around)
              isOne = true
              around = tape.parent(around)
            } else {
              first = container
              end = tape.after(container)
              isOneValue = true
              container = tape.parent(container)
            }
          isOneValue &&= isOne && from === first && to === end
          first = Math.min(first, from)
          end = Math.max(end, to)
        }
      }
    }
    this.isOutdated = true
    this.container = container
    this.first = first
    this.end = end
    this.isOneValue = isOneValue
  }

  read(): unknown {
    const { tape, container } = this
    if (tape.isBroken || !tape.count) throw new SyntaxError('Incomplete JSONC')
    if (!this.isOutdated) return this.value
    // Commas can only have changed where something is new.
    if (this.isLoose !== undefined)
      this.isLoose =
        container === NONE || this.isLoose
          ? this.hasLooseComma(0, tape.count)
          : this.endsWithComma(container) || this.hasLooseComma(this.first, this.end)
    if (container === NONE) this.value = tape.value(0)
    else {
      const path: number[] = []
      let at = this.isOneValue ? this.first : container
      for (; tape.parent(at) !== NONE; at = tape.parent(at)) path.push(at)
      this.value = this.renew(this.value, path, path.length)
    }
    this.isOutdated = false
    return this.value
  }

  /** The value of a file that the game accepts. Throws for others that {@link read} still reads. */
  readStrict(): unknown {
    const { tape } = this
    const value = this.read()
    this.isLoose ??= this.hasLooseComma(0, tape.count)
    if (this.isLoose || !isContainer(tape, 0)) throw new SyntaxError('Not a Bedrock JSON document')
    return value
  }

  private hasLooseComma(first: number, end: number): boolean {
    for (let at = first; at < end; at++)
      if (isContainer(this.tape, at) && this.endsWithComma(at)) return true
    return false
  }

  private endsWithComma(container: number): boolean {
    const { tape } = this
    let last = tape.after(container) - 1
    if (last === container) return false
    while (tape.parent(last) !== container) last = tape.parent(last)
    return commaAfter(tape, container, last) !== NONE
  }

  private renew(old: unknown, path: readonly number[], level: number): unknown {
    const { tape } = this
    if (!level) {
      if (this.isOneValue) return tape.value(this.first)
      const { container, first, end } = this
      if (!Array.isArray(old)) return tape.value(container)
      let index = 0
      for (let at = container + 1; at < first; at = tape.after(at)) index++
      const items = old.slice(0, index)
      for (let at = first; at < end; at = tape.after(at)) items.push(tape.value(at))
      // Whatever follows the new ones is the same as before.
      let rest = 0
      for (let at = end; at < tape.after(container); at = tape.after(at)) rest++
      for (let at = old.length - rest; at < old.length; at++) items.push(old[at])
      return items
    }
    const member = path[level - 1]!
    if (Array.isArray(old)) {
      const items = old.slice()
      const index = tape.indexOf(member)
      items[index] = this.renew(old[index], path, level - 1)
      return items
    }
    // Another member with the same name comes later, so this one cannot be seen.
    if (tape.child(tape.parent(member), tape.key(member)) !== member) return old
    const name = tape.keyText(member)
    const members = old as Record<string, unknown>
    return { ...members, [name]: this.renew(members[name], path, level - 1) }
  }
}

function isContainer(tape: Tape<Source>, entry: number): boolean {
  const kind = tape.kind(entry)
  return kind === OBJECT || kind === ARRAY
}

/**
 * The value of a document as it was at a version. Shares the tape of whatever else shows the
 * document. Without anything that does, the tape only changes when somebody asks.
 */
export function valueOf(
  document: EditorDocument,
  at: Pick<EditorDocument, 'text' | 'version'>,
  edit?: TextEdit
): unknown {
  return snapshotOf(document, at, edit).read()
}

/** {@link valueOf} the latest version, which has to be a file that the game accepts. */
export function strictValueOf(document: EditorDocument): unknown {
  return snapshotOf(document, document).readStrict()
}

function snapshotOf(
  document: EditorDocument,
  at: Pick<EditorDocument, 'text' | 'version'>,
  edit?: TextEdit
): Snapshot {
  let shared = SharedTape.of(document)
  const { tape, strings, isLive } = shared
  // Names stay, so a tape that nobody else has starts again once most of them are old ones.
  if (!isLive && !shared.isRead && strings.size > Math.max(MOST_NAMES, tape.count * 2)) {
    shared.drop()
    shared = SharedTape.of(document)
  }
  // It has gone on already, and does not go back.
  if (at.version < shared.version) return new Snapshot(new Tape<Source>(at.text, new Strings()))
  if (at.version > shared.version) shared.catchUp(at, edit)
  return (shared.snapshot ??= new Snapshot(shared.tape))
}
