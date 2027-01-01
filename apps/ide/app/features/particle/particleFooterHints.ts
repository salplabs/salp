import { HISTORY_KEYBINDS } from '~/shell/actions/historyKeybinds'
import { PARTICLE_KEYBINDS } from './particleKeybinds'
import type { FooterHint } from '~/workbench/editorPanels/footerHints'

/** What the pointer and keys do right now: with a particle picked or handles shown. */
export function particleEditorFooterHints(options: {
  playing: boolean
  picked: boolean
  handles: boolean
}): FooterHint[] {
  const hints: FooterHint[] = [
    {
      id: 'particle.playback.toggle',
      label: options.playing ? 'Pause particles' : 'Play particles',
      keybind: PARTICLE_KEYBINDS.togglePlayback,
      priority: 120,
      group: 'General'
    }
  ]
  if (options.picked)
    hints.push(
      {
        id: 'particle.camera.frameSelection',
        label: 'Focus particle',
        keybind: PARTICLE_KEYBINDS.focus,
        priority: 80
      },
      { id: 'particle.unpick', label: 'Let go', keys: ['click'], priority: 60 }
    )
  else hints.push({ id: 'particle.pick', label: 'Follow particle', keys: ['click'], priority: 60 })
  if (options.handles)
    hints.push({ id: 'particle.handles', label: 'Reshape', keys: ['drag'], priority: 50 })
  hints.push(
    {
      id: 'particle.reload',
      label: 'Reload',
      keybind: PARTICLE_KEYBINDS.reload,
      priority: 40,
      group: 'General'
    },
    {
      id: 'particle.undo',
      label: 'Undo',
      keybind: HISTORY_KEYBINDS.undo,
      keybindId: 'work.undo',
      priority: 20,
      group: 'General'
    }
  )
  return hints
}
