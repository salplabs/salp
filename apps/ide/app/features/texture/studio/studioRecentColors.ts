import { createSignal } from '@solidjs/signals'
import { packedToHex, packHex, type PackedColor } from '@salplabs/editor-texture/sprite'

const MAX_RECENT_COLORS = 16
const STORAGE_KEY = 'salp.texture.recentColors'

/** Put a color first, without repeating it, keeping the newest `max`. */
export function pushRecentColor(
  colors: readonly PackedColor[],
  color: PackedColor,
  max = MAX_RECENT_COLORS
): PackedColor[] {
  const packed = color >>> 0
  return [packed, ...colors.filter(entry => entry !== packed)].slice(0, max)
}

let colors: PackedColor[] | undefined
const listeners = new Set<() => void>()

function read(): PackedColor[] {
  if (colors) return colors
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]')
    colors = Array.isArray(parsed)
      ? parsed
          .flatMap(entry => (typeof entry === 'string' ? (packHex(entry) ?? []) : []))
          .slice(0, MAX_RECENT_COLORS)
      : []
  } catch {
    colors = []
  }
  return colors
}

/** Remember a color the user painted with, in every texture tab of this browser. */
function rememberRecentColor(color: PackedColor) {
  const previous = read()
  const next = pushRecentColor(previous, color)
  if (next.every((entry, index) => entry === previous[index])) return
  colors = next
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next.map(packedToHex)))
  } catch {
    // Private storage keeps the colors for this session.
  }
  for (const listener of listeners) listener()
}

/** Colors painted with most recently, newest first; shared by every studio. */
export function createRecentColors() {
  const [recent, setRecent] = createSignal<readonly PackedColor[]>(read())
  const listener = () => setRecent(read())
  listeners.add(listener)
  return {
    colors: recent,
    remember: rememberRecentColor,
    dispose: () => void listeners.delete(listener)
  }
}
