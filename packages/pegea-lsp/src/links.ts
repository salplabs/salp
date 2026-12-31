import {
  defineColor,
  defineMark,
  MarkBuffer,
  markData,
  MarkSet,
  markValue,
  paintOf,
  type EditorView
} from '@salplabs/pegea'
import type * as lsp from 'vscode-languageserver-protocol'
import type { Call } from './connection'
import type { AttachOptions, LanguageClient } from './client'
import type { OpenDocument } from './documents'
import { LONGEST_EXAMINED } from './labels'
import { offsetOf } from './positions'

export const LINK = defineMark({ paint: paintOf(defineColor('link')), place: 'under' })
const isMac = /Mac|iP(hone|ad|od)/.test(globalThis.navigator?.platform)
export const isHeld = (event: MouseEvent | KeyboardEvent) => (isMac ? event.metaKey : event.ctrlKey)

/** Opens links and definitions with a click while the command key is held. */
export function attachLinks(
  view: EditorView,
  file: OpenDocument,
  client: LanguageClient,
  host: AttachOptions
) {
  const { connection } = client
  const { document } = file
  const marks = new MarkSet()
  const found = new MarkBuffer()
  const untrack = document.track(marks)
  const abort = new AbortController()
  const { signal } = abort
  let links: readonly lsp.DocumentLink[] = []
  let askedVersion = -1
  let asked: Promise<void> | undefined
  let call: Call<'textDocument/documentLink'> | undefined
  let hasFailed = false
  let gesture = 0
  let hide: (() => void) | undefined

  const { canvas, content } = view
  const options = { signal }
  content.addEventListener('keydown', show, options)
  content.addEventListener('keyup', show, options)
  content.addEventListener('focusout', clear, options)
  canvas.addEventListener('pointermove', show, options)
  canvas.addEventListener('pointerleave', clear, options)
  canvas.addEventListener('mousedown', clicked, { signal, capture: true })

  return {
    openDefinition,
    marks,
    /** Settles once the marks are there, if they were asked for. */
    get ready() {
      return asked
    },
    cancelFollow() {
      gesture++
    },
    refresh() {
      askedVersion = -1
    },
    dispose() {
      abort.abort()
      clear()
      untrack()
    }
  }

  /** Goes to where the name at a position comes from. Returns whether the host handled it or a target was found. */
  async function openDefinition(position: number): Promise<boolean> {
    if (host.goToDefinition) {
      await host.goToDefinition(position)
      return true
    }
    const locations = await client.findDefinition(file, position)
    if (locations.length) host.openLocations(locations)
    return locations.length > 0
  }

  function show(event: KeyboardEvent | MouseEvent) {
    if (!isHeld(event)) return clear()
    askOnce()
    hide ??= view.showMarks(marks)
  }

  function clear() {
    hide?.()
    hide = undefined
    if (hasFailed) askedVersion = -1
  }

  /** Few texts are ever clicked in, so the server only reads them for links once that is likely. */
  function askOnce(): void {
    const { version } = document
    if (version === askedVersion) return
    askedVersion = version
    asked = ask(version)
  }

  async function clicked(event: MouseEvent) {
    if (!isHeld(event) || event.button !== 0 || event.altKey) return
    if (view.blockLayer.contains(event.target as Node) || view.gutterPartAt(event.clientX)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    // The key may have been pressed while something else had the focus.
    askOnce()
    const position = view.positionAt(event.clientX, event.clientY)
    const { version } = document
    const current = ++gesture
    await asked
    if (current !== gesture || document.version !== version || signal.aborted) return
    found.clear()
    marks.collect(position, position, found)
    const target = found.length ? links[markData(found.value[0]!)]?.target : undefined
    if (target) client.host.openLink(target)
    else await openDefinition(position)
  }

  async function ask(version: number): Promise<void> {
    const { text } = document
    call?.cancel()
    hasFailed = false
    if (!connection.capabilities?.documentLinkProvider || text.length > LONGEST_EXAMINED) return
    const request = connection.request('textDocument/documentLink', {
      textDocument: { uri: file.uri }
    })
    call = request
    const result = await request.orUndefined(signal)
    if (call !== request) return
    call = undefined
    hasFailed = result === undefined
    if (signal.aborted || document.version !== version) return
    if (result === undefined || (!result?.length && !marks.length)) return
    links = (result ?? []).toSorted(
      ({ range: { start: a } }, { range: { start: b } }) =>
        a.line - b.line || a.character - b.character
    )
    marks.set(
      links.map(({ range }) => offsetOf(text, range.start)),
      links.map(({ range }) => offsetOf(text, range.end)),
      links.map((_, index) => markValue(LINK, index))
    )
  }
}
