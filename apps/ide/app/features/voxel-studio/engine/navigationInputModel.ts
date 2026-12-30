import { scrollGestures, type ScrollSample, type ScrollSource } from '@salpland/pyrosome/orbit'

/** What two-finger scrolling does on trackpads and the Magic Mouse. */
type TouchScroll = 'orbit' | 'pan' | 'zoom'
type ScrollDevice = 'auto' | ScrollSource

export type NavigationPrefs = {
  /** Which kind of scroll input to assume; `auto` detects it. */
  device: ScrollDevice
  touchScroll: TouchScroll
  invertOrbit: boolean
  /** Multiplier for look and orbit speed. */
  sensitivity: number
  /** Animate zoom, framing and view changes. */
  smooth: boolean
}

export const DEFAULT_NAVIGATION_PREFS: NavigationPrefs = {
  device: 'auto',
  touchScroll: 'orbit',
  invertOrbit: false,
  sensitivity: 1,
  smooth: true
}

const STORAGE_KEY = 'salp.voxelStudio.navigation'

export function readNavigationPrefs(): NavigationPrefs {
  try {
    const raw = JSON.parse(
      window.localStorage.getItem(STORAGE_KEY) ?? '{}'
    ) as Partial<NavigationPrefs>
    return {
      device: raw.device === 'wheel' || raw.device === 'touch' ? raw.device : 'auto',
      touchScroll:
        raw.touchScroll === 'pan' || raw.touchScroll === 'zoom' ? raw.touchScroll : 'orbit',
      invertOrbit: raw.invertOrbit === true,
      sensitivity: Number.isFinite(raw.sensitivity)
        ? Math.max(0.25, Math.min(3, Number(raw.sensitivity)))
        : 1,
      smooth: raw.smooth !== false
    }
  } catch {
    return { ...DEFAULT_NAVIGATION_PREFS }
  }
}

export type WheelSample = ScrollSample & Pick<WheelEvent, 'metaKey' | 'shiftKey'>

type WheelIntent = 'zoom' | 'orbit' | 'pan'

/**
 * Tracks whether scroll input comes from a notched wheel or a touch surface
 * (trackpad, Magic Mouse) and keeps one intent for a whole gesture, so a
 * scroll never flips between orbiting and zooming halfway through.
 */
export function createWheelClassifier(prefs: () => NavigationPrefs) {
  const gestureOf = scrollGestures()
  let touchSeen = false
  let gestureIntent: WheelIntent = 'zoom'

  function intentFor(sample: WheelSample, source: ScrollSource): WheelIntent {
    if (sample.shiftKey) return source === 'touch' ? 'pan' : 'zoom'
    return source === 'touch' ? prefs().touchScroll : 'zoom'
  }

  /** Intent for this event, stable while events keep arriving. */
  function classify(sample: WheelSample): {
    intent: WheelIntent
    device: ScrollSource
    started: boolean
  } {
    const { source, started } = gestureOf(sample)
    const mode = prefs().device
    const device = mode === 'auto' ? source : mode
    if (mode === 'auto' && source === 'touch') touchSeen = true
    // Pinch (ctrlKey) and Command/Ctrl+scroll always zoom.
    const modifierIntent = sample.ctrlKey || sample.metaKey ? 'zoom' : null
    if (started || modifierIntent) gestureIntent = modifierIntent ?? intentFor(sample, device)
    return { intent: gestureIntent, device, started }
  }

  return {
    classify,
    get touchDetected() {
      return touchSeen
    }
  }
}

/** Normalize wheel deltas to pixels. */
export function wheelPixels(sample: Pick<WheelSample, 'deltaX' | 'deltaY' | 'deltaMode'>): {
  x: number
  y: number
} {
  const scale = sample.deltaMode === 1 ? 16 : sample.deltaMode === 2 ? 400 : 1
  return { x: sample.deltaX * scale, y: sample.deltaY * scale }
}

export function persistNavigationPrefs(value: NavigationPrefs): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  } catch {
    /* Storage is optional. */
  }
}
