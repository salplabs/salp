import { MarkBuffer, markValue, MarkSet, wordAt } from '@salplabs/pegea'
import { pause } from '@salplabs/pegea/extensions/pause'
import type { LanguageClient, LanguageFeatures } from './client'
import { isHeld, LINK } from './links'
import { offsetOf, textAt } from './positions'

/** Names that the pointer only passes, and keys of other commands, ask for nothing. */
const REST = 40
/** The characters of an identifier like `minecraft:block/stone`. */
const NAME_START = /[\w:./-]*$/
const NAME_END = /^[\w:./-]*/
const LONGEST_NAME = 256

/**
 * Underlines the name under the pointer while the command key is held, if a click there leads to
 * its definition. The pointer becomes a hand there, and on links.
 */
export function showDefinitions(
  { view, file, links }: LanguageFeatures,
  client: LanguageClient
): () => void {
  const { model, canvas, content } = view
  const marks = new MarkSet()
  const hide = view.showMarks(marks)
  const abort = new AbortController()
  const options = { signal: abort.signal }
  let pointer: PointerEvent | undefined
  let position = 0
  /** What the last question or its answer is about. */
  let from = -1
  let to = -1

  const ask = pause(async signal => {
    const { text } = model
    const at = position
    const isCurrent = () => !signal.aborted && model.text === text
    await links.ready
    if (!isCurrent()) return
    const link = new MarkBuffer()
    links.marks.collect(at, at, link)
    if (link.length) {
      from = link.from[0]!
      to = link.to[0]!
      content.style.cursor = 'pointer'
      return
    }
    const locations = await client.findDefinition(file, at, signal).catch(() => [])
    if (!isCurrent()) return
    // A definition does not lead to itself.
    const found = locations.find(
      ({ uri, range }) =>
        uri !== file.uri || at < offsetOf(text, range.start) || at > offsetOf(text, range.end)
    )
    if (!found) return
    const origin = found.originSelectionRange
    if (origin) {
      from = offsetOf(text, origin.start)
      to = offsetOf(text, origin.end)
    } else {
      const line = text.lineAt(at)
      const start = Math.max(text.lineStart(line), at - LONGEST_NAME)
      const end = Math.min(text.lineEnd(line), at + LONGEST_NAME)
      from = Math.min(from, at - NAME_START.exec(text.slice(start, at))![0].length)
      to = Math.max(to, at + NAME_END.exec(text.slice(at, end))![0].length)
    }
    marks.set([from], [to], [markValue(LINK, 0)])
    content.style.cursor = 'pointer'
  })

  function clear() {
    ask()
    from = to = -1
    if (marks.length) marks.clear()
    content.style.cursor = ''
  }

  function update(event: MouseEvent | KeyboardEvent) {
    const at =
      pointer && isHeld(event) && !view.blockLayer.contains(pointer.target as Node)
        ? textAt(view, pointer)
        : null
    if (at === null) return clear()
    if (at >= from && at <= to) return
    clear()
    const word = wordAt(model.text, at)
    if (!/\w/.test(model.text.slice(word.anchor, word.head))) return
    position = at
    from = word.anchor
    to = word.head
    ask(REST)
  }

  canvas.addEventListener(
    'pointermove',
    event => {
      pointer = event.pointerType === 'touch' || event.buttons ? undefined : event
      update(event)
    },
    options
  )
  canvas.addEventListener(
    'pointerleave',
    () => {
      pointer = undefined
      clear()
    },
    options
  )
  content.addEventListener('keydown', update, options)
  content.addEventListener('keyup', update, options)
  content.addEventListener('focusout', clear, options)
  const unsubscribe = model.subscribe(({ changes }) => {
    if (changes.length) clear()
  })
  return () => {
    abort.abort()
    unsubscribe()
    clear()
    hide()
  }
}
