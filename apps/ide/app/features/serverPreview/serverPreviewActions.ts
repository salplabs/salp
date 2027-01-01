import { serverBlockFileOpener, serverEntityFileOpener } from './serverPreviewFileOpeners'
import type { EditorActionGroup } from '~/workbench/editor/editorActions'

export function serverPreviewActions(
  kind: 'server-entity-preview' | 'server-block-preview',
  reload?: () => void | Promise<void>
): EditorActionGroup[] {
  const category = kind === 'server-entity-preview' ? 'Server Entity' : 'Server Block'
  return [
    {
      id: `${kind === 'server-entity-preview' ? 'server-entity' : 'server-block'}.preview`,
      label: category,
      displayMode: 'expanded',
      actions: [
        {
          id: 'preview.reload',
          title: 'Reload',
          tooltip: 'Reload preview',
          icon: 'i-lucide-refresh-cw',
          category,
          defaultKeybind: { key: 'r', primary: true },
          run: reload
        }
      ]
    }
  ]
}

export function serverPreviewSettingsActions(
  kind: 'server-entity-preview' | 'server-block-preview'
): EditorActionGroup[] {
  const groups = serverPreviewActions(kind)
  const { sourceAction, icon } =
    kind === 'server-entity-preview' ? serverEntityFileOpener : serverBlockFileOpener
  if (sourceAction) groups[0]!.actions.unshift({ ...sourceAction, icon })
  return groups
}
