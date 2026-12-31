import { Popup } from './popup'
import {
  createSelection,
  replaceSelections,
  defineColor,
  defineMark,
  mapPosition,
  MarkSet,
  markValue,
  OUTLINE,
  paintOf,
  rangeFrom,
  rangeTo,
  type Change,
  type Changes,
  type EditorView,
  type Selection,
  type SelectionRange,
  type Update
} from '@salplabs/pegea'

/** Places in a text where the user goes on typing, ordered by their tab stop. The last one is `$0`. */
interface Fields {
  readonly choices?: (string[] | undefined)[]
  readonly stop: number[]
  readonly from: number[]
  readonly to: number[]
}

export interface Snippet extends Fields {
  readonly text: string
  readonly stops: number
}

interface Placeholder {
  readonly number: number
  readonly from: number
  readonly to: number
}

const VARIABLE = /[A-Za-z_]\w*/y
const NUMBER = /\d+/y

/**
 * Reads the snippet syntax of LSP: `$1`, `${1:text}`, also inside each other, and `${1|a,b|}`,
 * which becomes its first choice. A variable becomes its default. Without a `$0`, the last stop is
 * at the end.
 */
export function parseSnippet(template: string, filename = ''): Snippet {
  if (!template.includes('$') && !template.includes('\\'))
    return { text: template, stops: 1, stop: [0], from: [template.length], to: [template.length] }
  const defaults = new Map<number, string>()
  let parsed = new SnippetParser(template, defaults, filename).parse()
  // A stop can repeat before the place that has its text. Then the text is known from now on.
  for (const { number, from, to } of parsed.found)
    if (number && to > from && !defaults.has(number))
      defaults.set(number, parsed.text.slice(from, to))
  if (parsed.found.some(({ number, from, to }) => from === to && defaults.has(number)))
    parsed = new SnippetParser(template, defaults, filename).parse()

  const { text, found } = parsed
  if (!found.some(({ number }) => number === 0))
    found.push({ number: 0, from: text.length, to: text.length })
  const order = [...new Set(found.map(({ number }) => number))].sort(
    (a, b) => (a || Infinity) - (b || Infinity)
  )
  const fields = found
    .map(({ number, from, to }) => ({ stop: order.indexOf(number), from, to }))
    .sort((a, b) => a.stop - b.stop || a.from - b.from)
  return {
    text,
    stops: order.length,
    choices: parsed.options && order.map(n => parsed.options!.get(n)),
    stop: fields.map(({ stop }) => stop),
    from: fields.map(({ from }) => from),
    to: fields.map(({ to }) => to)
  }
}

class SnippetParser {
  text = ''
  readonly found: Placeholder[] = []
  options?: Map<number, string[]>
  private at = 0

  constructor(
    private readonly template: string,
    private readonly defaults: ReadonlyMap<number, string>,
    private readonly filename: string
  ) {}

  parse(): this {
    this.read(false)
    return this
  }

  /** Reads to the end, or to the bracket that closes a placeholder. */
  private read(isNested: boolean): void {
    const { template } = this
    while (this.at < template.length) {
      const char = template[this.at]!
      const next = template[this.at + 1]
      if (char === '\\' && next && '$}\\'.includes(next)) {
        this.text += next
        this.at += 2
      } else if (isNested && char === '}') return
      else {
        this.at++
        if (char === '$') this.readStop()
        else this.text += char
      }
    }
  }

  private variable(key: string) {
    return key === 'TM_FILENAME'
      ? this.filename
      : key === 'TM_FILENAME_BASE'
        ? this.filename.replace(/(?!^)\.[^.]*$/, '')
        : ''
  }
  private readStop(): void {
    const { template, defaults } = this
    const from = this.text.length
    const plain = this.match(NUMBER)
    if (plain !== undefined) return this.add(Number(plain), from, defaults.get(Number(plain)))
    if (template[this.at] !== '{') {
      const key = this.match(VARIABLE)
      this.text += key === undefined ? '$' : this.variable(key)
      return
    }
    this.at++
    const digits = this.match(NUMBER)
    const key = digits === undefined ? this.match(VARIABLE) : undefined
    if (digits === undefined && key === undefined) {
      this.text += '${'
      return
    }
    const number = digits === undefined ? undefined : Number(digits)
    let text: string | undefined
    const count = this.found.length
    if (template[this.at] === ':') {
      this.at++
      this.read(true)
    } else if (template[this.at] === '|') {
      const end = template.indexOf('|}', this.at)
      const choices = template.slice(this.at + 1, end < 0 ? undefined : end)
      const items = choices.split(/(?<!\\),/).map(s => s.replace(/\\(.)/g, '$1'))
      text = items[0]
      if (number !== undefined) (this.options ??= new Map()).set(number, items)
      this.at = end < 0 ? template.length : end + 1
    } else if (number !== undefined) text = defaults.get(number)
    if (template[this.at] === '}') this.at++
    if (number !== undefined) this.add(number, from, text)
    else if (key && this.variable(key)) {
      this.text = this.text.slice(0, from) + this.variable(key)
      this.found.length = count
    }
  }

  private add(number: number, from: number, text = ''): void {
    this.text += text
    this.found.push({ number, from, to: this.text.length })
  }

  private match(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.at
    const found = pattern.exec(this.template)?.[0]
    if (found) this.at += found.length
    return found
  }
}

/** Gives the lines after the first the indentation of the line that the snippet goes into. */
export function indentSnippet(snippet: Snippet, indent: string, unit: string): Snippet {
  if (!snippet.text.includes('\n')) return snippet
  let text = ''
  let read = 0
  const from = [...snippet.from]
  const to = [...snippet.to]
  for (const { index } of snippet.text.matchAll(/\n/g)) {
    const start = index + 1
    let end = start
    while (snippet.text[end] === '\t') end++
    text += snippet.text.slice(read, start) + indent + unit.repeat(end - start)
    const shift = text.length - end
    // Later lines overwrite this for what lies behind them.
    snippet.from.forEach((offset, field) => offset >= start && (from[field] = offset + shift))
    snippet.to.forEach((offset, field) => offset >= start && (to[field] = offset + shift))
    read = end
  }
  return { ...snippet, text: text + snippet.text.slice(read), from, to }
}

const FIELD = defineMark({ paint: paintOf(defineColor('field')), place: 'text' })
const ACTIVE_FIELD = defineMark({
  paint: paintOf(defineColor('field-active'), OUTLINE),
  place: 'text'
})

interface Place {
  readonly from: number
  readonly to: number
}

interface Session extends Fields {
  readonly stops: number
  active: number
}

/**
 * Leads through the stops of inserted snippets. A snippet inside another one comes first, and
 * then the outer one goes on.
 */
export class Snippets {
  private sessions: Session[] = []
  private readonly fields = new MarkSet()
  private readonly cleanups: (() => void)[]

  private picker?: Popup
  constructor(
    private readonly view: EditorView,
    private readonly uri = ''
  ) {
    this.cleanups = [view.showMarks(this.fields), view.model.subscribe(this.updated)]
  }

  get isActive(): boolean {
    return this.sessions.length > 0
  }

  dispose(): void {
    this.picker?.dispose()
    for (const cleanup of this.cleanups) cleanup()
  }

  /**
   * Inserts a snippet in place of one or more parts of the text, along with other changes
   * elsewhere. With several parts, its stops are in all of them at once, and the
   * first one gets the main caret.
   */
  insert(
    places: readonly Place[],
    template: string,
    options: { others?: readonly Change[]; keepsIndent?: boolean } = {}
  ): boolean {
    const { model, indentUnit } = this.view
    const { text } = model
    let filename = ''
    if (template.includes('TM_FILENAME')) {
      filename = this.uri.split(/[?#]/, 1)[0]!.split('/').pop()!
      try {
        filename = decodeURIComponent(filename)
      } catch {
        /* Keep the literal filename. */
      }
    }
    const parsed = parseSnippet(template.replace(/\r\n?/g, '\n'), filename)
    const changes = [...(options.others ?? [])]
    const session: Session = {
      choices: parsed.choices,
      stops: parsed.stops,
      active: 0,
      stop: [],
      from: [],
      to: []
    }
    for (const { from, to } of places) {
      const lineStart = text.lineStart(text.lineAt(from))
      const indent = /^[ \t]*/.exec(text.slice(lineStart, Math.min(from, lineStart + 256)))![0]
      const snippet = options.keepsIndent ? parsed : indentSnippet(parsed, indent, indentUnit)
      changes.push({ from, to, insert: text.create(snippet.text) })
      session.stop.push(...snippet.stop)
      session.from.push(...snippet.from)
      session.to.push(...snippet.to)
    }
    // What is inserted right at a place comes before the snippet.
    const { length } = parsed.stop
    places.forEach(({ from }, place) => {
      let start = from
      for (const change of changes)
        if (change.to <= from && change !== changes[changes.length - places.length + place])
          start += change.insert.length - (change.to - change.from)
      for (let field = place * length; field < (place + 1) * length; field++) {
        session.from[field]! += start
        session.to[field]! += start
      }
    })
    const isInserted = model.edit({
      changes,
      selection: selectionAt(session, 0)
    })
    if (isInserted && session.stops > 1) {
      this.sessions.push(session)
      this.show()
    }
    this.view.reveal()
    return isInserted
  }

  /** Goes to the next or the previous stop. Returns false if there is no snippet. */
  move(direction: -1 | 1): boolean {
    const session = this.sessions.at(-1)
    if (!session || session.active + direction < 0) return false
    session.active += direction
    const selection = selectionAt(session, session.active)
    if (session.active === session.stops - 1) this.sessions.pop()
    this.view.model.select(selection)
    this.show()
    this.view.reveal()
    return true
  }

  /** Leaves all snippets. Returns false if there is none. */
  leave(): boolean {
    if (!this.isActive) return false
    this.sessions = []
    this.show()
    return true
  }

  private readonly updated = ({ changes }: Update): void => {
    if (!this.isActive) return
    for (const session of this.sessions) moveFields(session, changes)
    const { ranges } = this.view.model.selection
    const { length } = this.sessions
    let hasMoved = changes.length > 0
    this.sessions = this.sessions.filter(session => {
      if (contains(session, session.active, ranges)) return true
      // Text that is typed elsewhere ends a snippet, but the caret can go to its other stops.
      if (changes.length) return false
      for (let stop = 0; stop < session.stops - 1; stop++)
        if (contains(session, stop, ranges)) {
          session.active = stop
          return (hasMoved = true)
        }
      return false
    })
    if (hasMoved || this.sessions.length < length) this.show()
  }

  choose(direction: number) {
    const session = this.sessions.at(-1)
    const items = session?.choices?.[session.active]
    if (!session || !items) return false
    const { model } = this.view
    const selection = selectionAt(session, session.active)
    const { anchor, head } = selection.ranges[0]!
    const index = items.indexOf(model.text.slice(anchor, head))
    model.select(selection)
    replaceSelections(model, () => ({
      insert: items[(index + direction + items.length) % items.length]!
    }))
    model.select(selectionAt(session, session.active))
    return true
  }
  private show(): void {
    this.picker?.hide()
    const session = this.sessions.at(-1)
    if (!session) return this.fields.clear()
    const items = session.choices?.[session.active]
    if (items) {
      const picker = (this.picker ??= new Popup(this.view))
      const select = document.createElement('select')
      select.setAttribute('aria-label', 'Snippet choice')
      select.style.cssText = 'font:inherit;background:inherit;color:inherit;padding:5px'
      const { anchor, head } = selectionAt(session, session.active).ranges[0]!
      for (const item of items) select.add(new Option(item, item))
      select.value = this.view.model.text.slice(anchor, head)
      select.onchange = () => {
        const index = items.indexOf(this.view.model.text.slice(anchor, head))
        this.choose(select.selectedIndex - index)
        this.view.focus()
      }
      picker.element.classList.add('salp-popup-text')
      picker.element.replaceChildren(select)
      picker.show(anchor, false)
    }
    // Empty stops and the last one are not visible.
    const shown = session.from
      .map((_, field) => field)
      .filter(
        field =>
          session.from[field]! < session.to[field]! && session.stop[field]! < session.stops - 1
      )
      .sort((a, b) => session.from[a]! - session.from[b]!)
    this.fields.set(
      shown.map(field => session.from[field]!),
      shown.map(field => session.to[field]!),
      shown.map(field =>
        markValue(session.stop[field] === session.active ? ACTIVE_FIELD : FIELD, 0)
      )
    )
  }
}

/** Only the active stop grows with text at its ends, so typing never gets into the one beside it. */
function moveFields({ stop, from, to, active }: Session, changes: Changes): void {
  if (!changes.length) return
  for (let field = 0; field < stop.length; field++) {
    const side = stop[field] === active ? -1 : 1
    from[field] = mapPosition(from[field]!, changes, side)
    to[field] = Math.max(from[field]!, mapPosition(to[field]!, changes, side < 0 ? 1 : -1))
  }
}

function contains(session: Session, stop: number, ranges: readonly SelectionRange[]): boolean {
  return ranges.every(range =>
    session.stop.some(
      (other, field) =>
        other === stop &&
        session.from[field]! <= rangeFrom(range) &&
        rangeTo(range) <= session.to[field]!
    )
  )
}

function selectionAt(session: Session, stop: number): Selection {
  const ranges: SelectionRange[] = []
  session.stop.forEach((other, field) => {
    if (other === stop) ranges.push({ anchor: session.from[field]!, head: session.to[field]! })
  })
  return createSelection(ranges, 0)
}
