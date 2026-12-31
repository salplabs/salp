import { isProjectTypesPath } from '@salplabs/ide-runtime/protocol'
import { mapPosition, Text, type EditorDocument, type Language } from '@salplabs/pegea'
import { peek, type PeekLease } from '@salplabs/pegea/extensions/peek'
import { offsetOf, positionOf } from '@salplabs/pegea-lsp'
import { announce, hintRef, iconSvg } from '@salplabs/ui'
import { createRoot } from '@solidjs/signals'
import type { Location, Position } from 'vscode-languageserver-protocol'
import { editorLanguages } from '../../extensions/languages'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import type { CodeEditor } from './codeEditor'
import { languageFromPath } from './editorLanguage'
import { codeLanguage } from './languages'

const MOST_LINES = 7
const HEADER_HEIGHT = 32
const BORDERS = 2

/** The file of a definition, with the text that the peek shows. */
interface Source {
  readonly uri: string
  readonly path: string
  readonly text: Text
  readonly language: Language
  readonly isReadonly: boolean
}

interface Match {
  readonly index: number
  readonly path: string
  readonly isReadonly: boolean
  /** How many lines high it is. */
  readonly count: number
  readonly preview: ReturnType<typeof peek>
}

/**
 * Shows the definitions below the line of `position`, one at a time, until `signal` aborts.
 * Returns false if none of them could be shown.
 */
export function showDefinitions(
  editor: CodeEditor,
  client: IdeLanguageClient,
  locations: readonly Location[],
  position: number,
  signal: AbortSignal
): Promise<boolean> {
  const { text } = editor.model
  const own = locations.findIndex(
    ({ uri, range }) =>
      uri === editor.file?.uri &&
      offsetOf(text, range.start) <= position &&
      position <= offsetOf(text, range.end)
  )
  // A definition does not lead to itself, so the one after it comes first.
  return new DefinitionPeek(editor, client, locations, signal).open(own + 1, text.lineAt(position))
}

/** Where the definitions are. Their positions follow edits, so going on still leads to them. */
class Places {
  private readonly positions: Position[]
  private readonly followed = new Map<EditorDocument, { uri: string; stop(): void }>()

  constructor(
    private readonly client: IdeLanguageClient,
    private readonly locations: readonly Location[],
    private readonly onMoved: () => void
  ) {
    this.positions = locations.map(({ range }) => range.start)
    for (const { uri } of locations) this.follow(uri)
  }

  get length(): number {
    return this.locations.length
  }

  uriOf(index: number): string {
    return this.locations[index]!.uri
  }

  positionOf(index: number): Position {
    return this.positions[index]!
  }

  /** Follows the edits of a file if it is open. */
  follow(uri: string, document = documentOf(this.client, uri)): void {
    if (!document || this.followed.has(document)) return
    const stop = document.subscribe(({ before, after, changes }) => {
      this.locations.forEach((location, index) => {
        if (location.uri !== uri) return
        const offset = mapPosition(offsetOf(before, this.positions[index]!), changes, 1)
        this.positions[index] = positionOf(after, offset)
      })
      this.onMoved()
    })
    this.followed.set(document, { uri, stop })
  }

  /** Lets go of the documents that closed. */
  dropClosed(): void {
    for (const [document, { uri, stop }] of this.followed)
      if (documentOf(this.client, uri) !== document) {
        stop()
        this.followed.delete(document)
      }
  }

  dispose(): void {
    for (const { stop } of this.followed.values()) stop()
  }
}

/** The panel around the matches. It stays where it is while they take turns in it. */
class DefinitionPeek {
  private readonly places: Places
  private readonly panel = document.createElement('section')
  private readonly label = document.createElement('span')
  private readonly folder = document.createElement('span')
  private readonly file = document.createElement('span')
  private readonly counter = document.createElement('span')
  private readonly mostLines: number
  private removeHints?: () => void
  private shown?: Match
  /** The match that was asked for last. It is not the one on the screen if it loads or failed. */
  private wanted = 0
  private isLoading = false
  private request = 0

  constructor(
    private readonly editor: CodeEditor,
    private readonly client: IdeLanguageClient,
    locations: readonly Location[],
    private readonly signal: AbortSignal
  ) {
    const { view } = editor
    this.places = new Places(client, locations, () => this.describe())
    this.mostLines = view.height
      ? Math.max(1, Math.min(MOST_LINES, Math.floor(view.height / view.lineHeight) - 3))
      : MOST_LINES
    this.build()
    signal.addEventListener('abort', this.dispose, { once: true })
  }

  private get hasSeveral(): boolean {
    return this.places.length > 1
  }

  /** Starts with a match, or with the next one that can be loaded. */
  async open(first: number, line: number): Promise<boolean> {
    const { view } = this.editor
    for (let tried = 0; !this.shown && tried < this.places.length; tried++)
      await this.show(this.wrap(first + tried), !tried)
    if (!this.shown || this.signal.aborted) return false
    const height = this.shown.count * view.lineHeight + HEADER_HEIGHT + BORDERS
    const block = view.addBlocks([{ line, isAbove: false, height, render: () => this.panel }])[0]!
    this.signal.addEventListener('abort', () => block.remove(), { once: true })
    const top = view.layout.topOf(line) - view.scrollTop
    if (top < 0 || top + view.lineHeight + height > view.height)
      view.scrollToLine(line, -Math.max(0, view.height - height - view.lineHeight))
    view.flush()
    this.shown.preview.element.focus({ preventScroll: true })
    return true
  }

  private readonly dispose = () => {
    this.shown?.preview.close()
    this.places.dispose()
    this.removeHints?.()
    this.panel.remove()
  }

  private close(): void {
    this.editor.commands.closeDefinition()
    this.editor.view.focus()
  }

  private wrap(index: number): number {
    const { length } = this.places
    return (index + length) % length
  }

  // Matches

  private step(direction: -1 | 1): void {
    const shown = this.shown!.index
    let next = this.wrap(this.wanted + direction)
    // The one that could not be loaded is not on the screen, so going back means the one before.
    if (next === shown && !this.isLoading) next = this.wrap(next + direction)
    if (next === shown) this.cancelLoading()
    else void this.show(next)
  }

  private cancelLoading(): void {
    this.wanted = this.shown!.index
    this.isLoading = false
    this.request++
  }

  /** Replaces what the panel shows as soon as the match is there, unless another was asked for. */
  private async show(index: number, reportsFailure = true): Promise<void> {
    const { client, editor, signal } = this
    if (signal.aborted) return
    const request = ++this.request
    this.wanted = index
    this.isLoading = true
    let source: Source | null = null
    let failure: unknown
    try {
      source = await loadSource(editor, client, this.places.uriOf(index))
    } catch (error) {
      failure = error
    }
    if (request !== this.request || signal.aborted) return
    this.isLoading = false
    if (source) this.replace(index, source)
    else if (!reportsFailure) return
    else if (failure) editor.panels.showError(failure, 'Could not load the definition')
    else editor.panels.showMessage('Could not load the definition.', 'error')
  }

  private replace(index: number, source: Source): void {
    const { places, mostLines, shown: previous } = this
    const { uri, path, text, language, isReadonly } = source
    places.follow(uri)
    const count = this.hasSeveral ? mostLines : Math.min(mostLines, text.lines)
    const target = offsetOf(text, places.positionOf(index))
    const line = text.lineAt(target)
    const first = Math.max(0, Math.min(line - Math.floor(count / 3), text.lines - count))
    const preview = peek(
      this.editor.view,
      text,
      language,
      first,
      target,
      count,
      isReadonly ? null : signal => this.acquire(source, signal),
      () => {
        if (this.shown?.preview === preview) this.editor.commands.closeDefinition()
      }
    )
    this.shown = { index, path, isReadonly, count, preview }
    this.panel.append(preview.element)
    if (previous) {
      // The keyboard goes first. Otherwise closing would give it back to the editor.
      if (previous.preview.element.contains(document.activeElement))
        preview.element.focus({ preventScroll: true })
      previous.preview.close()
      places.dropClosed()
    }
    this.describe()
    if (this.hasSeveral) announce(`${this.counter.textContent}, ${this.label.textContent}`)
  }

  private async acquire(source: Source, signal: AbortSignal): Promise<PeekLease | null> {
    const { editor, client } = this
    try {
      const lease = await acquireSource(editor, client, source, signal)
      if (lease === 'changed') {
        editor.panels.showMessage('The file changed. Find the definition again.')
        editor.commands.closeDefinition()
        return null
      }
      if (lease && !signal.aborted) this.places.follow(source.uri, lease.document)
      return lease
    } catch (error) {
      if (!signal.aborted) editor.panels.showError(error, 'Could not edit the definition')
      return null
    }
  }

  // Header

  private describe(): void {
    if (!this.shown) return
    const { index, path, isReadonly } = this.shown
    const { line, character } = this.places.positionOf(index)
    const folderEnd = Math.max(0, path.lastIndexOf('/'))
    this.folder.textContent = path.slice(0, folderEnd)
    this.file.textContent = `${path.slice(folderEnd)}:${line + 1}:${character + 1}${isReadonly ? ' · Read only' : ''}`
    this.counter.textContent = `${index + 1} of ${this.places.length}`
  }

  private build(): void {
    const { panel, label, folder, file } = this
    panel.className = 'border-y border-[var(--salp-accent)] bg-[var(--salp-surface)]'
    const header = document.createElement('div')
    header.className =
      'flex h-8 items-center gap-2 bg-[var(--salp-surface-elevated)] text-[var(--salp-text-highlighted)] px-2 font-sans text-xs'
    // A path that is too long loses the end of its folder, never the name of the file.
    label.className = 'flex min-w-0 flex-1'
    folder.className = 'truncate'
    file.className = 'max-w-full shrink-0 truncate'
    label.append(folder, file)
    header.append(label)
    if (this.hasSeveral) this.addStepper(header)
    const open = button('Open in tab', () => {
      const { index, path } = this.shown!
      this.editor.commands.closeDefinition()
      void this.client.project.openLocation(path, this.places.positionOf(index), true)
    })
    open.classList.add('px-2')
    header.append(
      open,
      iconButton('x', 'Close definition', () => this.close())
    )
    panel.append(header)
    panel.onkeydown = event => {
      event.stopPropagation()
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        this.close()
      }
    }
    panel.onmousedown = panel.onpointerdown = (event: Event) => event.stopPropagation()
  }

  /** Everything whose width changes is left of the buttons, so they stay under the pointer. */
  private addStepper(header: HTMLElement): void {
    this.counter.className = 'shrink-0 tabular-nums text-[var(--salp-text-muted)]'
    const previous = iconButton('chevron-left', 'Previous definition', () => this.step(-1))
    const next = iconButton('chevron-right', 'Next definition', () => this.step(1))
    previous.setAttribute('aria-keyshortcuts', 'Shift+F12')
    next.setAttribute('aria-keyshortcuts', 'F12')
    // A click leaves the keyboard in the code. Safari would take it away from the whole panel.
    previous.onmousedown = next.onmousedown = event => event.preventDefault()
    this.removeHints = createRoot(dispose => {
      hintRef({ content: 'Previous definition', shortcuts: ['Shift', 'F12'], described: true })(
        previous
      )
      hintRef({ content: 'Next definition', shortcuts: ['F12'], described: true })(next)
      return dispose
    })
    header.append(this.counter, previous, next)
    // The code keeps its keys to itself, so this has to come before it.
    this.panel.addEventListener(
      'keydown',
      event => {
        const { key, shiftKey, altKey, ctrlKey, metaKey, isComposing, repeat } = event
        if (key !== 'F12' || altKey || ctrlKey || metaKey || isComposing) return
        event.preventDefault()
        event.stopPropagation()
        // The key that opened the peek may still be down.
        if (!repeat) this.step(shiftKey ? -1 : 1)
      },
      { capture: true }
    )
  }
}

function button(content: string, run: () => void): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.className =
    'grid h-6 min-w-6 shrink-0 cursor-pointer place-items-center rounded-md outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)] [&>svg]:size-4'
  element.innerHTML = content
  element.onclick = run
  return element
}

function iconButton(icon: string, name: string, run: () => void): HTMLButtonElement {
  const element = button(iconSvg(icon)!, run)
  element.setAttribute('aria-label', name)
  return element
}

// Files

const unixLines = (text: string) => text.replace(/\r\n?/g, '\n')

function documentOf({ documents, project }: IdeLanguageClient, uri: string) {
  const path = project.toProjectPath(uri)
  return documents.get(uri)?.document ?? (path ? project.documentOf(path) : undefined)
}

/** Reads what an open file contains now, or a closed one from disk, without opening it. */
async function loadSource(
  editor: CodeEditor,
  client: IdeLanguageClient,
  uri: string
): Promise<Source | null> {
  const path = client.project.toProjectPath(uri)
  if (!path) return null
  const loaded = documentOf(client, uri) ? null : await client.project.loadFile(path)
  const document = documentOf(client, uri)
  if (!document && !loaded) return null
  const languages = editorLanguages(client.contributedLanguages)
  const language =
    client.documents.get(uri)?.document.language ??
    codeLanguage(languageFromPath(path, languages), languages)
  return {
    uri,
    path,
    text: document?.text.rescan(language) ?? Text.of(unixLines(loaded!.content), language),
    language,
    isReadonly:
      isReadonlyResourcePath(path) ||
      isProjectTypesPath(path) ||
      (!!document && !canEdit(editor, document))
  }
}

const canEdit = (editor: CodeEditor, document: EditorDocument) =>
  document.canEdit() && !(document === editor.document && editor.isReadOnly)

/**
 * Opens a file for editing, which is the first time that the peek holds its document. Looking at a
 * closed file never opens it. The file must still contain what the user sees.
 */
async function acquireSource(
  editor: CodeEditor,
  client: IdeLanguageClient,
  { uri, path, text, language }: Source,
  signal: AbortSignal
): Promise<PeekLease | 'changed' | null> {
  const { project } = client
  const disk = documentOf(client, uri) ? null : await project.loadFile(path)
  if (signal.aborted || isReadonlyResourcePath(path)) return null
  const document = documentOf(client, uri)
  if (document?.text !== text) {
    const content = document?.text.toString() ?? (disk && unixLines(disk.content))
    if (content !== text.toString()) return 'changed'
  }
  if (document && !canEdit(editor, document)) return null
  const lease =
    document && (document === editor.document || !project.acquirePeek)
      ? { document, retainUnsaved() {}, release() {} }
      : project.acquirePeek?.(path, disk?.content)
  if (!lease) return null
  try {
    const opened = client.documents.get(uri)
    if (!opened) lease.document.language = language
    const close = client.open(
      uri,
      opened?.languageId ?? client.languageIdForPath(path),
      lease.document
    )
    return {
      document: lease.document,
      retainUnsaved: lease.retainUnsaved,
      release() {
        close()
        lease.release()
      }
    }
  } catch (error) {
    lease.release()
    throw error
  }
}
