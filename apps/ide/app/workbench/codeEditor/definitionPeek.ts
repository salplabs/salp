import { isProjectTypesPath } from '@salpland/ide-runtime/protocol'
import { mapPosition, Text } from '@salpland/pegea'
import { peek, type PeekLease } from '@salpland/pegea/extensions/peek'
import { offsetOf, positionOf } from '@salpland/pegea-lsp'
import type { Location } from 'vscode-languageserver-protocol'
import { editorLanguages } from '../../extensions/languages'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import type { CodeEditor } from './codeEditor'
import { languageFromPath } from './editorLanguage'
import { codeLanguage } from './languages'

/** Only activation takes a workspace reference. Looking at a closed file never opens a tab. */
export async function showDefinition(
  editor: CodeEditor,
  client: IdeLanguageClient,
  { uri, range }: Location,
  anchor: number,
  signal: AbortSignal,
  current: () => boolean
): Promise<boolean> {
  const { project } = client
  const { view, commands, panels } = editor
  const path = project.toProjectPath(uri)
  const shared = () =>
    client.documents.get(uri)?.document ?? (path ? project.documentOf(path) : undefined)
  const loaded = !shared() && path ? await project.loadFile(path) : null
  if (!current()) return false
  const source = shared()
  if (!path || (!source && !loaded)) {
    panels.showMessage('Could not load the definition.', 'error')
    return false
  }
  const version = source?.version
  const languages = editorLanguages(client.contributedLanguages)
  const language =
    client.documents.get(uri)?.document.language ??
    codeLanguage(languageFromPath(path, languages), languages)
  const text =
    source?.text.rescan(language) ?? Text.of(loaded!.content.replace(/\r\n?/g, '\n'), language)
  const readonly =
    isReadonlyResourcePath(path) ||
    isProjectTypesPath(path) ||
    (editor.document === source && editor.isReadOnly) ||
    (source && !source.canEdit())
  const target = Math.min(range.start.line, text.lines - 1)
  const count = Math.max(
    1,
    Math.min(7, view.height ? Math.floor(view.height / view.lineHeight) - 3 : 7)
  )
  const first = Math.max(0, Math.min(target - Math.floor(count / 3), text.lines - count))
  let position = range.start
  const panel = document.createElement('section')
  panel.className = 'border-y border-[var(--salp-accent)] bg-[var(--salp-surface)]'
  const header = document.createElement('div')
  header.className =
    'flex h-8 items-center gap-2 bg-[var(--salp-surface-elevated)] text-[var(--salp-text-highlighted)] px-2 font-sans text-xs'
  const label = document.createElement('span')
  label.className = 'min-w-0 flex-1 truncate'
  const describe = () => {
    label.textContent =
      `${path}:${position.line + 1}:${position.character + 1}` + (readonly ? ' · Read only' : '')
  }
  describe()
  const button = (name: string, run: () => void) => {
    const action = document.createElement('button')
    action.type = 'button'
    action.className =
      'shrink-0 cursor-pointer rounded-md px-2 py-1 outline-none hover:bg-[var(--salp-state-hover)] focus-visible:bg-[var(--salp-state-focus)]'
    action.textContent = name
    action.onclick = run
    return action
  }
  const open = button('Open in tab', () => {
    commands.closeDefinition()
    void project.openLocation(path, position, true)
  })
  const close = button('×', () => {
    commands.closeDefinition()
    view.focus()
  })
  close.classList.add('text-lg', 'leading-none')
  close.setAttribute('aria-label', 'Close definition')
  header.append(label, open, close)

  let untrack: (() => void) | undefined
  function track(doc: PeekLease['document']) {
    let offset = offsetOf(doc.text, position)
    untrack = doc.subscribe(({ changes, after }) => {
      offset = mapPosition(offset, changes, 1)
      position = positionOf(after, offset)
      describe()
    })
  }
  if (source) track(source)
  const acquire = async (): Promise<PeekLease | null> => {
    if (readonly || signal.aborted) return null
    let lease: PeekLease | null | undefined
    try {
      // An inactive preview owns no document. Only re-read a closed file when
      // the user starts editing it, so we never seed a buffer with stale text.
      const disk = source ? null : await project.loadFile(path)
      if (signal.aborted || isReadonlyResourcePath(path)) return null
      if (
        shared() !== source ||
        source?.version !== version ||
        (!source && disk?.content !== loaded?.content)
      ) {
        panels.showMessage('The file changed. Find the definition again.')
        commands.closeDefinition()
        return null
      }
      if (source && (!source.canEdit() || (source === editor.document && editor.isReadOnly)))
        return null
      lease =
        source && (source === editor.document || !project.acquirePeek)
          ? { document: source, retainUnsaved() {}, release() {} }
          : project.acquirePeek?.(path, disk?.content)
      if (!lease) return null
      const opened = client.documents.get(uri)
      if (!opened) lease.document.language = language
      const release = client.open(
        uri,
        opened?.languageId ?? client.languageIdForPath(path),
        lease.document
      )
      if (!source) track(lease.document)
      const held = lease
      return {
        document: held.document,
        retainUnsaved: held.retainUnsaved,
        release() {
          release()
          held.release()
        }
      }
    } catch (error) {
      lease?.release()
      if (!signal.aborted) panels.showError(error, 'Could not edit the definition')
      return null
    }
  }
  const preview = peek(view, text, language, first, target, count, acquire, () => {
    untrack?.()
    block.remove()
    panel.remove()
    commands.closeDefinition()
  })
  if (readonly) {
    preview.element.setAttribute('aria-label', 'Read-only definition')
    preview.element.onclick = null
  }
  panel.append(header, preview.element)
  panel.onkeydown = event => {
    event.stopPropagation()
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault()
      commands.closeDefinition()
      view.focus()
    }
  }
  panel.onmousedown = panel.onpointerdown = (event: Event) => event.stopPropagation()
  const line = editor.model.text.lineAt(anchor)
  const height = Math.min(count, text.lines) * view.lineHeight + 34
  const block = view.addBlocks([{ line, isAbove: false, height, render: () => panel }])[0]!
  signal.addEventListener('abort', preview.close, { once: true })
  const top = view.layout.topOf(line) - view.scrollTop
  if (top < 0 || top + view.lineHeight + height > view.height)
    view.scrollToLine(line, -Math.max(0, view.height - height - view.lineHeight))
  view.flush()
  preview.element.focus({ preventScroll: true })
  return true
}
