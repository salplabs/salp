import { lspPanelHandlers } from './panelHandlers'
import type * as lsp from 'vscode-languageserver-protocol'
import { EditorView, showDialog, type Command, type KeyBinding } from '@codemirror/view'
import { LSPPlugin } from './plugin'
export type DefinitionResponse = lsp.Location | lsp.Location[] | lsp.LocationLink[] | null
export type DefinitionTarget = { uri: string; range: lsp.Range }

function getDefinition(plugin: LSPPlugin, pos: number) {
  return plugin.client.request<lsp.DefinitionParams, DefinitionResponse>(
    'textDocument/definition',
    {
      textDocument: { uri: plugin.uri },
      position: plugin.toPosition(pos)
    }
  )
}

export function definitionTargets(response: DefinitionResponse): DefinitionTarget[] {
  if (!response) return []
  const values = Array.isArray(response) ? response : [response]
  return values.map(value =>
    'targetUri' in value
      ? { uri: value.targetUri, range: value.targetSelectionRange || value.targetRange }
      : { uri: value.uri, range: value.range }
  )
}

function chooseDefinition(
  view: EditorView,
  targets: readonly DefinitionTarget[]
): Promise<DefinitionTarget | null> {
  if (targets.length < 2) return Promise.resolve(targets[0] ?? null)
  const handler = view.state.facet(lspPanelHandlers).definition
  if (handler) return handler(view, targets)
  return new Promise(resolve => {
    let settled = false
    const finish = (target: DefinitionTarget | null) => {
      if (settled) return
      settled = true
      resolve(target)
    }
    const { result } = showDialog(view, {
      class: 'cm-lsp-definition-picker',
      focus: true,
      content: (_view, close) => {
        let list = document.createElement('div')
        list.className = 'cm-lsp-definition-list'
        for (let target of targets) {
          let button = document.createElement('button')
          button.type = 'button'
          button.className = 'cm-lsp-definition-target'
          let file = decodeURIComponent(target.uri.split('/').pop() || target.uri)
          button.textContent = `${file}:${target.range.start.line + 1}:${target.range.start.character + 1}`
          button.addEventListener('click', () => {
            finish(target)
            close()
          })
          list.appendChild(button)
        }
        return list
      }
    })
    void result.then(() => finish(null))
  })
}

function jumpToOrigin(
  view: EditorView,
  type: { get: typeof getDefinition; capability: keyof lsp.ServerCapabilities },
  pos = view.state.selection.main.head
): boolean {
  const plugin = LSPPlugin.get(view)
  if (!plugin || plugin.client.hasCapability(type.capability) === false) return false
  plugin.client.sync()
  plugin.client.withMapping(mapping =>
    type.get(plugin, pos).then(
      async response => {
        if (LSPPlugin.get(view) !== plugin) return
        let loc = await chooseDefinition(view, definitionTargets(response))
        if (!loc || LSPPlugin.get(view) !== plugin) return

        return (
          loc.uri == plugin.uri
            ? Promise.resolve(view)
            : plugin.client.workspace.displayFile(loc.uri, loc.range.start)
        ).then(target => {
          if (!target) return
          let mapped = mapping.getMapping(loc.uri)
            ? mapping.mapPosition(loc.uri, loc.range.start)
            : plugin.fromPosition(loc.range.start, target.state.doc)
          target.dispatch({
            selection: { anchor: mapped },
            scrollIntoView: true,
            userEvent: 'select.definition'
          })
        })
      },
      error => plugin.reportError('Find definition failed', error)
    )
  )
  return true
}

/// Jump to the definition of the symbol at the cursor. To support
/// cross-file jumps, you'll need to implement
/// [`Workspace.displayFile`](#lsp-client.Workspace.displayFile).
export const jumpToDefinition: Command = view =>
  jumpToOrigin(view, {
    get: getDefinition,
    capability: 'definitionProvider'
  })

/// Jump to the definition of the symbol at `pos`.
export function jumpToDefinitionAt(view: EditorView, pos: number): boolean {
  return jumpToOrigin(
    view,
    {
      get: getDefinition,
      capability: 'definitionProvider'
    },
    pos
  )
}

/// Ctrl/Cmd-click jumps to the definition under the pointer.
export const jumpToDefinitionClick = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return false
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
    if (pos == null) return false
    if (!jumpToDefinitionAt(view, pos)) return false
    event.preventDefault()
    return true
  }
})

/// Binds F12 to [`jumpToDefinition`](#lsp-client.jumpToDefinition).
export const jumpToDefinitionKeymap: readonly KeyBinding[] = [
  { key: 'F12', run: jumpToDefinition, preventDefault: true }
]
