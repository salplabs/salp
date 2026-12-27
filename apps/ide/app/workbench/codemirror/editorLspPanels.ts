import {
  lspPanelHandlers,
  LSPPlugin,
  type DefinitionTarget,
  type ReferenceLocation,
  type WorkspaceMapping
} from '@salpland/codemirror-lsp'
import type { EditorView } from '@codemirror/view'
import {
  closeEditorDialog,
  requestEditorChoice,
  showEditorList,
  showEditorMessage,
  type EditorListItem
} from './editorPanels'

function decodedPath(uri: string): string {
  try {
    return decodeURIComponent(uri.replace(/^file:\/\//, ''))
  } catch {
    return uri
  }
}

function projectRoot(view: EditorView): string {
  const root = LSPPlugin.get(view)?.client.config.rootUri ?? ''
  return root.endsWith('/') ? root : `${root}/`
}

/** Same name + directory split Quick Open uses; files outside the project keep a short tail. */
export function fileParts(
  uri: string,
  root: string
): { name: string; directory: string; path: string } {
  const inside = root.length > 1 && uri.startsWith(root)
  const relative = decodedPath(inside ? uri.slice(root.length) : uri)
  const segments = relative.split('/').filter(Boolean)
  const name = segments.pop() ?? uri
  if (inside) return { name, directory: segments.join('/'), path: relative }
  const directory = segments.slice(-2).join('/')
  return {
    name,
    directory: directory && segments.length > 2 ? `…/${directory}` : directory,
    path: relative
  }
}

function locationLabel(line: number, column: number): string {
  return `${line}:${column}`
}

function fileRow(
  uri: string,
  root: string,
  line: number,
  column: number
): Pick<EditorListItem, 'title' | 'detail' | 'location' | 'filePath' | 'icon'> {
  const parts = fileParts(uri, root)
  return {
    title: parts.name,
    // Match Quick Open: file name over its directory, with the caret as a trailing location.
    detail: parts.directory || undefined,
    location: locationLabel(line, column),
    filePath: parts.path,
    icon: 'file'
  }
}

function chooseDefinition(view: EditorView, targets: readonly DefinitionTarget[]) {
  const root = projectRoot(view)
  return requestEditorChoice(view, {
    title: 'Go to definition',
    icon: 'file',
    emptyMessage: 'No definitions found.',
    items: targets.map(target =>
      fileRow(target.uri, root, target.range.start.line + 1, target.range.start.character + 1)
    )
  }).then(index => (index === null ? null : (targets[index] ?? null)))
}

function showReferences(
  view: EditorView,
  locations: readonly ReferenceLocation[],
  mapping: WorkspaceMapping
) {
  const items: EditorListItem[] = []
  const root = projectRoot(view)
  for (const { file, range } of locations) {
    const doc = file.getView()?.state.doc ?? file.doc
    const from = mapping.mapPosition(file.uri, range.start, 1)
    const to = mapping.mapPosition(file.uri, range.end, -1)
    if (from < 0 || to < from || from > doc.length) continue
    const line = doc.lineAt(from)
    items.push({
      ...fileRow(file.uri, root, line.number, from - line.from + 1),
      description: line.text.slice(
        Math.max(0, from - line.from - 40),
        Math.min(line.length, to - line.from + 60)
      ),
      run: async () => {
        const plugin = LSPPlugin.get(view)
        if (!plugin) return
        // Capture the mapped position before displaying another tab disposes this panel.
        const position = mapping.mapPosition(file.uri, range.start, 1)
        const target =
          file.uri === plugin.uri
            ? view
            : await plugin.client.workspace.displayFile(file.uri, range.start)
        if (
          !target ||
          LSPPlugin.get(target)?.uri !== file.uri ||
          position < 0 ||
          position > target.state.doc.length
        )
          return
        target.dispatch({
          selection: { anchor: position },
          scrollIntoView: true,
          userEvent: 'select.reference'
        })
        target.focus()
      }
    })
  }
  showEditorList(view, {
    title: 'References',
    icon: 'i-lucide-list-tree',
    items,
    emptyMessage: 'No references found.',
    closeOnSelect: false,
    source: 'references',
    anchor: null,
    dispose: () => mapping.destroy()
  })
}

export function editorLspPanelsExtension() {
  return lspPanelHandlers.of({
    message: showEditorMessage,
    definition: chooseDefinition,
    references: showReferences,
    closeReferences: view => closeEditorDialog(view, null, 'references')
  })
}
