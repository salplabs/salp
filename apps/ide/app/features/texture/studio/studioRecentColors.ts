import { Cell } from '~/shared/cell'
import { runWithOwner } from '@solidjs/signals'
import { packedToHex, packHex, type PackedColor } from '@salplabs/editor-texture/sprite'

const MAX_RECENT_COLORS = 16
const STORAGE_KEY = 'salp.texture.recentColors'

let shared: Cell<readonly PackedColor[]> | undefined

function read(): PackedColor[] {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(parsed)
      ? parsed
          .flatMap(entry => (typeof entry === 'string' ? (packHex(entry) ?? []) : []))
          .slice(0, MAX_RECENT_COLORS)
      : []
  } catch {
    return []
  }
}

/** Every texture tab in this window shares the same recent colors. */
export function recentColors() {
  const colors = (shared ??= runWithOwner(null, () => new Cell<readonly PackedColor[]>(read())))

  function remember(color: PackedColor) {
    const packed = color >>> 0
    const previous = colors.now
    if (previous[0] === packed) return
    const next = [packed, ...previous.filter(entry => entry !== packed)].slice(0, MAX_RECENT_COLORS)
    colors.set(next)
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next.map(packedToHex)))
    } catch {
      // Private storage keeps the colors for this session.
    }
  }

  return { colors: () => colors.value, remember }
}
