import type { ToolId } from '@salpland/editor-texture/sprite'
import type { FooterHint } from '~/workbench/panels/footerHints'
import { HISTORY_KEYBINDS } from '~/utils/historyKeybinds'
import { TEXTURE_KEYBINDS } from '../textureKeybinds'

export type StudioHintState = {
  tool: ToolId
  hasSelection: boolean
  canAnimate: boolean
}

const PICK: FooterHint = {
  id: 'texture.pick',
  label: 'Pick color',
  keys: ['alt', 'LMB'],
  priority: 110
}
const SECONDARY: FooterHint = {
  id: 'texture.secondary',
  label: 'Secondary color',
  keys: ['RMB'],
  priority: 105
}
const ADD_SELECTION: FooterHint = {
  id: 'texture.add-selection',
  label: 'Add to selection',
  keys: ['shift'],
  priority: 110
}
const SUBTRACT_SELECTION: FooterHint = {
  id: 'texture.subtract-selection',
  label: 'Subtract',
  keys: ['alt'],
  priority: 108
}

/** Status bar hints for the studio's active tool, then its general keys. */
export function studioFooterHints(state: StudioHintState): FooterHint[] {
  const hints: FooterHint[] = []
  switch (state.tool) {
    case 'pencil':
    case 'eraser':
      hints.push(
        {
          id: 'texture.line',
          label: 'Line from last point',
          keys: ['shift', 'LMB'],
          priority: 120
        },
        PICK
      )
      if (state.tool === 'pencil') hints.push(SECONDARY)
      hints.push({ id: 'texture.brush-size', label: 'Brush size', keys: ['[', ']'], priority: 100 })
      break
    case 'line':
    case 'rectangle':
    case 'ellipse':
      hints.push(
        {
          id: 'texture.constrain',
          label:
            state.tool === 'line' ? 'Snap angle' : state.tool === 'rectangle' ? 'Square' : 'Circle',
          keys: ['shift'],
          priority: 120
        },
        PICK,
        SECONDARY,
        { id: 'texture.brush-size', label: 'Stroke width', keys: ['[', ']'], priority: 100 }
      )
      break
    case 'bucket':
      hints.push(PICK, SECONDARY)
      break
    case 'gradient':
      hints.push({
        id: 'texture.gradient-reverse',
        label: 'Secondary to primary',
        keys: ['RMB'],
        priority: 110
      })
      break
    case 'pick':
      hints.push({
        id: 'texture.pick-secondary',
        label: 'Pick secondary',
        keys: ['RMB'],
        priority: 110
      })
      break
    case 'marquee':
    case 'lasso':
    case 'wand':
      hints.push(ADD_SELECTION, SUBTRACT_SELECTION)
      break
    case 'move':
      hints.push({
        id: 'texture.move',
        label: state.hasSelection ? 'Move selection' : 'Move layer',
        keys: ['drag'],
        priority: 110
      })
      break
  }
  if (state.hasSelection)
    hints.push(
      { id: 'texture.cancel-selection', label: 'Deselect', keys: ['escape'], priority: 95 },
      { id: 'texture.delete-selection', label: 'Delete pixels', keys: ['backspace'], priority: 90 }
    )
  hints.push(
    { id: 'texture.pan', label: 'Pan', keys: ['space', 'drag'], priority: 60 },
    { id: 'texture.zoom', label: 'Zoom', keys: ['mod', 'wheel'], priority: 59 }
  )
  if (state.canAnimate)
    hints.push(
      { id: 'texture.frames', label: 'Previous/next frame', keys: [',', '.'], priority: 50 },
      { id: 'texture.play', label: 'Play', keys: ['enter'], priority: 49 }
    )
  hints.push(
    { id: 'texture.focus', label: 'Hide panels', keys: ['f'], priority: 40, group: 'General' },
    { id: 'texture.fit', label: 'Fit canvas', keys: ['mod', '0'], priority: 39, group: 'General' },
    {
      id: 'texture.undo',
      label: 'Undo',
      keybind: HISTORY_KEYBINDS.undo,
      keybindId: 'work.undo',
      priority: 30,
      group: 'General'
    },
    {
      id: 'texture.redo',
      label: 'Redo',
      keybind: HISTORY_KEYBINDS.redo,
      keybindId: 'work.redo',
      priority: 29,
      group: 'General'
    },
    {
      id: 'texture.copy',
      label: 'Copy selection',
      keybind: TEXTURE_KEYBINDS.copy,
      priority: 28,
      group: 'General'
    },
    {
      id: 'texture.cut',
      label: 'Cut selection',
      keybind: TEXTURE_KEYBINDS.cut,
      priority: 27,
      group: 'General'
    },
    {
      id: 'texture.paste',
      label: 'Paste selection',
      keybind: TEXTURE_KEYBINDS.paste,
      priority: 26,
      group: 'General'
    },
    {
      id: 'texture.selectAll',
      label: 'Select all',
      keybind: TEXTURE_KEYBINDS.selectAll,
      priority: 25,
      group: 'General'
    },
    {
      id: 'texture.swapColors',
      label: 'Swap colors',
      keybind: TEXTURE_KEYBINDS.swapColors,
      priority: 24,
      group: 'General'
    }
  )
  return hints
}
