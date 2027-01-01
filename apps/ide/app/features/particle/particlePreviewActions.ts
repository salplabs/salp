import { particleEditFileOpener, particlePreviewFileOpener } from './particleFileOpeners'
import type { EditorActionGroup } from '~/workbench/editor/editorActions'

export function particlePreviewActions(reload?: () => void | Promise<void>): EditorActionGroup[] {
  return [
    {
      id: 'particle.preview',
      label: 'Particle Studio',
      displayMode: 'expanded',
      actions: [
        {
          id: 'preview.reload',
          title: 'Reload',
          tooltip: 'Reload preview',
          icon: 'i-lucide-refresh-cw',
          category: 'Particle Studio',
          defaultKeybind: { key: 'r', primary: true },
          run: reload
        }
      ]
    }
  ]
}

export function particlePreviewSettingsActions(): EditorActionGroup[] {
  const groups = particlePreviewActions()
  groups[0]!.actions.unshift(
    ...[particlePreviewFileOpener, particleEditFileOpener].flatMap(opener =>
      opener.sourceAction
        ? [
            {
              ...opener.sourceAction,
              icon: opener.icon
            }
          ]
        : []
    )
  )
  return groups
}
