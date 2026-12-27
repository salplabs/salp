import { ariaKeyshortcuts, formatShortcut } from '@ui-sdk/core'

export type KeyboardPlatform = 'mac' | 'windows' | 'linux'
export type KeyboardKey = { label: string; description?: string }

/** The platform whose keyboard conventions apply, from the browser's platform string. */
export function keyboardPlatform(): KeyboardPlatform {
  if (typeof navigator === 'undefined') return 'linux'
  const platform = navigator.platform || navigator.userAgent
  return /Mac|iPhone|iPad|iPod/.test(platform) ? 'mac' : /Win/.test(platform) ? 'windows' : 'linux'
}
const SYMBOL_NAMES: Record<string, string> = {
  '⌘': 'Command',
  '⌥': 'Option',
  '⇧': 'Shift',
  '⌃': 'Control',
  '↵': 'Enter',
  '↩': 'Enter',
  '⏎': 'Enter',
  '⌫': 'Backspace',
  '⌦': 'Delete',
  '⎋': 'Escape',
  '⇥': 'Tab',
  '⇪': 'Caps Lock',
  '↑': 'Arrow Up',
  '↓': 'Arrow Down',
  '←': 'Arrow Left',
  '→': 'Arrow Right',
  '␣': 'Space'
}
const ALIASES: Record<string, string> = {
  cmd: 'meta',
  command: 'meta',
  primary: 'mod',
  control: 'ctrl',
  opt: 'alt',
  option: 'alt',
  return: 'enter',
  esc: 'escape',
  del: 'delete',
  spacebar: 'space'
}
// The browser's key names, read out as words.
const SPOKEN: Record<string, string> = { Meta: 'Command', Alt: 'Option', Control: 'Control' }

/** Stands between the two strokes of a chord in a list of keys, like `['mod', 'K', 'then', 'S']`. */
export const CHORD_SEPARATOR = 'then'

/**
 * One physical key per Kbd, labelled the way ui-sdk formats shortcuts for the platform, like `⌘`
 * and `⌥` on Apple platforms and `Ctrl` and `Alt` elsewhere. Sequences are composed by the caller.
 */
export function keyboardKey(value: string, platform = keyboardPlatform()): KeyboardKey {
  if (Object.hasOwn(SYMBOL_NAMES, value)) return { label: value, description: SYMBOL_NAMES[value] }
  if (value === ' ') return { label: 'Space' }
  if (value === CHORD_SEPARATOR) return { label: value }
  if (!value.trim()) return { label: '' }
  // A single character is its own label, and `+` would read as ui-sdk's separator.
  if (value.length === 1) return { label: value.toUpperCase() }
  const name = value.trim().toLowerCase().replace(/[ _-]/g, '')
  const apple = platform === 'mac'
  // ui-sdk names the Windows and Linux key Meta; the keyboards print Win and Super.
  if (['meta', 'cmd', 'command', 'super', 'win', 'windows'].includes(name) && !apple)
    return platform === 'windows' ? { label: 'Win', description: 'Windows' } : { label: 'Super' }
  const key = ALIASES[name] ?? name
  const label = formatShortcut(key, apple).replace(/[⁦-⁩]/g, '')
  const token = ariaKeyshortcuts(key, apple)
  const spoken = (label !== token && SPOKEN[token]) || token.replace(/([a-z])([A-Z])/g, '$1 $2')
  return label === spoken ? { label } : { label, description: spoken }
}

/**
 * A whole combination as one label, the way native menus print it: `⌘⌥C` on Apple platforms and
 * `Ctrl+Alt+C` elsewhere. A chord's strokes are spaced apart: `⌘K S`. The description reads each
 * key out as a word.
 */
export function keyboardCombo(
  values: readonly string[],
  platform = keyboardPlatform()
): KeyboardKey {
  const split = values.indexOf(CHORD_SEPARATOR)
  if (split >= 0) {
    const first = keyboardCombo(values.slice(0, split), platform)
    const second = keyboardCombo(values.slice(split + 1), platform)
    return {
      label: `${first.label} ${second.label}`,
      description: `${first.description ?? first.label} then ${second.description ?? second.label}`
    }
  }
  const keys = values.map(value => keyboardKey(value, platform))
  const label = keys.map(key => key.label).join(platform === 'mac' ? '' : '+')
  const spoken = keys.map(key => key.description ?? key.label).join(' ')
  return spoken === label ? { label } : { label, description: spoken }
}
