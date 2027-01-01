import { HISTORY_KEYBINDS } from '~/shell/actions/historyKeybinds'
import { MODEL_KEYBINDS } from './modelKeybinds'
import type { FooterHint } from '~/workbench/editorPanels/footerHints'

export function modelEditorFooterHints(options: {
  tool: string
  hasSelection: boolean
  animateOpen: boolean
  hasKeyframe: boolean
}): FooterHint[] {
  const hints: FooterHint[] = [
    { id: 'model.tool.move', label: 'Move', keybind: MODEL_KEYBINDS.move, priority: 40 },
    { id: 'model.tool.rotate', label: 'Rotate', keybind: MODEL_KEYBINDS.rotate, priority: 39 },
    { id: 'model.tool.scale', label: 'Scale', keybind: MODEL_KEYBINDS.scale, priority: 38 }
  ]
  if (options.animateOpen && options.hasKeyframe) {
    hints.push(
      {
        id: 'model.animate.prev-key',
        label: 'Previous keyframe',
        keys: ['left'],
        priority: 120
      },
      {
        id: 'model.animate.next-key',
        label: 'Next keyframe',
        keys: ['right'],
        priority: 119
      }
    )
  }
  if (options.hasSelection && !options.animateOpen) {
    hints.push(
      { id: 'model.focus', label: 'Focus', keys: ['f'], priority: 70 },
      { id: 'model.nudge', label: 'Nudge', keys: ['left', 'right'], priority: 60 },
      {
        id: 'model.duplicate',
        label: 'Duplicate',
        keybind: MODEL_KEYBINDS.duplicate,
        keybindId: 'model.duplicateCube',
        priority: 50
      }
    )
  }
  if (options.hasSelection || (options.animateOpen && options.hasKeyframe)) {
    hints.push({
      id: 'model.delete',
      label: options.animateOpen ? 'Remove keyframe' : 'Delete selection',
      keys: ['backspace'],
      priority: 90
    })
  }
  if (options.tool !== 'select' || options.animateOpen) {
    hints.push({
      id: 'model.escape',
      label: options.animateOpen ? 'Clear keyframe' : 'Select tool',
      keys: ['escape'],
      priority: 80
    })
  }
  hints.push(
    {
      id: 'model.undo',
      label: 'Undo',
      keybind: HISTORY_KEYBINDS.undo,
      keybindId: 'work.undo',
      priority: 20,
      group: 'General'
    },
    {
      id: 'model.redo',
      label: 'Redo',
      keybind: HISTORY_KEYBINDS.redo,
      keybindId: 'work.redo',
      priority: 19,
      group: 'General'
    }
  )
  return hints
}
