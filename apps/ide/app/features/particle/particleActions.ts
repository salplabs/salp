import type { EditorAction, EditorActionGroup } from '~/workbench/editor/editorActions'
import { PARTICLE_KEYBINDS } from './particleKeybinds'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { ParticleDiagnostic } from '@salpland/particle-renderer/core'
import type { EditorPanelActionState } from '~/workbench/panels/editorPanels'
import { PARTICLE_PANELS } from './particlePanels'
import type { ParticlePreviewSettings } from './types'
import type { ParticleView } from './particleViews'
import type { PreviewCameraView } from '~/shared/preview/previewContracts'

export type ParticleEditorActionState = {
  view: ParticleView
  panels: EditorPanelActionState
  projection?: 'perspective' | 'orthographic'
  ready?: boolean
  playing: boolean
  time: number
  cameraView: PreviewCameraView
  texturePath: string | null
  diagnostics?: ParticleDiagnostic[]
  previewSettings?: ParticlePreviewSettings
}

/** Keep action-bar state complete even while a particle pane is mounting. */
export const particlePanelLayoutState = PARTICLE_PANELS.layoutState

export function createParticleEditorActions(
  state: ParticleEditorActionState | null,
  pane: EditorPaneHandle | null
): EditorActionGroup[] {
  const transport: EditorAction[] = [
    {
      id: 'particle.playback.toggle',
      control: 'toggle',
      pressed: () => !!state?.playing,
      disabled: () => state?.ready === false,
      title: () => (state?.playing ? 'Pause particles' : 'Play particles'),
      icon: () => (state?.playing ? 'i-lucide-pause' : 'i-lucide-play'),
      tooltip: () => (state?.playing ? 'Pause particles' : 'Play particles'),
      category: 'Particle Studio',
      surfaces: { tabBar: false },
      defaultKeybind: PARTICLE_KEYBINDS.togglePlayback,
      run: () => pane?.capabilities?.playback?.toggle?.()
    },
    {
      id: 'particle.playback.reset',
      disabled: () => state?.ready === false,
      title: 'Reset particles',
      icon: 'i-lucide-rotate-ccw',
      tooltip: 'Reset particle playback',
      category: 'Particle Studio',
      surfaces: { tabBar: false },
      run: () => {
        if (pane?.capabilities?.playback?.reset) pane.capabilities.playback.reset()
        else pane?.capabilities?.playback?.stop?.()
      }
    },
    {
      id: 'particle.playback.stop',
      title: 'Stop particles',
      icon: 'i-lucide-square',
      category: 'Particle Studio',
      surfaces: { tabBar: false },
      disabled: () => state?.ready === false,
      run: () => pane?.capabilities?.playback?.stop?.()
    },
    {
      id: 'particle.playback.step',
      title: 'Advance one frame',
      icon: 'i-lucide-step-forward',
      category: 'Particle Studio',
      surfaces: { tabBar: false },
      disabled: () => state?.ready === false,
      run: () => pane?.capabilities?.playback?.step?.()
    },
    {
      id: 'particle.source.open',
      title: 'Open Source',
      icon: 'i-lucide-file-code-2',
      tooltip: 'Open particle JSON as text',
      category: 'Particle Studio',
      run: () => pane?.capabilities?.assetLinks?.openSource?.()
    },
    {
      id: 'particle.texture.edit',
      title: 'Edit Texture',
      icon: 'i-lucide-paintbrush',
      tooltip: 'Open the linked texture in the Texture Studio',
      category: 'Particle Studio',
      disabled: () => !state?.texturePath,
      run: () => pane?.capabilities?.assetLinks?.openTexture?.()
    },
    {
      id: 'particle.reload',
      title: 'Reload',
      icon: 'i-lucide-refresh-cw',
      tooltip: 'Reload particle source and texture assets',
      category: 'Particle Studio',
      defaultKeybind: PARTICLE_KEYBINDS.reload,
      run: () => pane?.reload?.()
    }
  ]

  const panels = PARTICLE_PANELS.actionGroup(state?.panels, pane)
  const recipe = panels.actions.find(action => action.id === 'particle.panel.recipe')
  if (recipe) {
    recipe.badge = () => state?.diagnostics?.length || undefined
    recipe.badgeColor = () =>
      state?.diagnostics?.some(item => item.severity === 'error')
        ? 'error'
        : state?.diagnostics?.some(item => item.severity === 'warning')
          ? 'warning'
          : 'info'
  }

  return [
    {
      id: 'particle.editor',
      label: 'Particle Studio',
      displayMode: 'expanded',
      actions: transport
    },
    {
      id: 'particle.viewport',
      label: 'Viewport',
      actions: [
        ...(
          ['perspective', 'front', 'back', 'right', 'left', 'top', 'bottom'] as const
        ).map<EditorAction>(view => ({
          id: `particle.camera.${view}`,
          title: view[0]!.toUpperCase() + view.slice(1),
          icon: 'i-lucide-box',
          category: 'Particle Studio',
          surfaces: { tabBar: false },
          control: 'toggle',
          pressed: () => state?.cameraView === view,
          defaultKeybind: {
            key:
              view === 'perspective'
                ? '0'
                : view === 'front' || view === 'back'
                  ? '1'
                  : view === 'right' || view === 'left'
                    ? '3'
                    : '7',
            alt: view === 'back' || view === 'left' || view === 'bottom'
          },
          run: () => pane?.capabilities?.viewport?.setCameraView?.(view)
        })),
        {
          id: 'particle.camera.projection',
          control: 'toggle',
          pressed: () => state?.projection === 'orthographic',
          title: 'Toggle projection',
          icon: 'i-lucide-box',
          category: 'Particle Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: '5' },
          run: () => pane?.capabilities?.viewport?.toggleProjection?.()
        },
        {
          id: 'particle.camera.frameAll',
          title: 'Frame all',
          icon: 'i-lucide-maximize',
          category: 'Particle Studio',
          surfaces: { tabBar: false },
          defaultKeybind: { key: 'home' },
          run: () => pane?.capabilities?.viewport?.frameAll?.()
        },
        {
          id: 'particle.camera.frameSelection',
          title: 'Focus particle',
          icon: 'i-lucide-scan',
          category: 'Particle Studio',
          surfaces: { tabBar: false },
          defaultKeybind: PARTICLE_KEYBINDS.focus,
          run: () => pane?.capabilities?.viewport?.frameSelection?.()
        }
      ]
    },
    panels
  ]
}
