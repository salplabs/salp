import {
  Accessor,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack
} from '@solidjs/signals'

import { isMacPlatform } from '~/utils/keyboard'

type WindowChromeGeometry = {
  x: number
  y: number
  width: number
  height: number
}

export type WindowChromeOptions = {
  native?: boolean | Accessor<boolean>
}

type WindowChromeMetricsInput = {
  native: boolean
  mac: boolean
  mobile: boolean
  overlayVisible: boolean
  geometry?: WindowChromeGeometry | null
}

const DESKTOP_TOOLBAR_HEIGHT = 40
const WCO_TOOLBAR_HEIGHT = 33
const WCO_TOOLBAR_EXTRA_HEIGHT = 1

export function windowChromeMetrics(input: WindowChromeMetricsInput) {
  if (input.native) {
    return {
      heightCss: `${DESKTOP_TOOLBAR_HEIGHT}px`,
      height: DESKTOP_TOOLBAR_HEIGHT,
      nativeMacInsetCss: input.mac ? '78px' : '0px'
    }
  }
  if (input.mobile) {
    return { heightCss: '0px', height: 0, nativeMacInsetCss: '0px' }
  }
  if (input.overlayVisible) {
    return {
      heightCss: `calc(env(titlebar-area-height, ${WCO_TOOLBAR_HEIGHT}px) + ${WCO_TOOLBAR_EXTRA_HEIGHT}px)`,
      height: (input.geometry?.height ?? WCO_TOOLBAR_HEIGHT) + WCO_TOOLBAR_EXTRA_HEIGHT,
      // titlebar-area-x already accounts for macOS traffic lights in WCO.
      nativeMacInsetCss: '0px'
    }
  }
  return {
    heightCss: `${DESKTOP_TOOLBAR_HEIGHT}px`,
    height: DESKTOP_TOOLBAR_HEIGHT,
    nativeMacInsetCss: '0px'
  }
}

export function windowChromeGeometryStyle(geometry: WindowChromeGeometry | null) {
  return geometry
    ? {
        '--titlebar-area-x': `${geometry.x}px`,
        '--titlebar-area-y': `${geometry.y}px`,
        '--titlebar-area-width': `${geometry.width}px`,
        '--titlebar-area-height': `${geometry.height}px`
      }
    : {}
}

type WindowControlsOverlayEvent = Event & {
  visible: boolean
  titlebarAreaRect: DOMRect
}

type WindowControlsOverlayLike = {
  visible: boolean
  getTitlebarAreaRect: () => DOMRect
  addEventListener: (
    type: 'geometrychange',
    listener: (event: WindowControlsOverlayEvent) => void
  ) => void
  removeEventListener: (
    type: 'geometrychange',
    listener: (event: WindowControlsOverlayEvent) => void
  ) => void
}

function toGeometry(rect: DOMRect): WindowChromeGeometry {
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
}

function createWindowChrome(options: WindowChromeOptions = {}) {
  const native = createMemo(
    () => !!(typeof options.native === 'function' ? options.native() : options.native)
  )
  const [mac, setMac] = createSignal(false)
  const [mobile, setMobile] = createSignal(false)
  const [overlayVisible, setOverlayVisible] = createSignal(false)
  const [geometry, setGeometry] = createSignal<WindowChromeGeometry | null>(null)
  let mediaQuery: MediaQueryList | undefined
  let overlay: WindowControlsOverlayLike | undefined

  function updateMobile() {
    setMobile(() => mediaQuery?.matches ?? false)
    if (overlay) updateOverlay()
  }

  function updateOverlay(event?: WindowControlsOverlayEvent) {
    if (!overlay || native() || mediaQuery?.matches) {
      setOverlayVisible(() => false)
      setGeometry(() => null)
      return
    }
    const current = overlay
    const visible = event?.visible ?? current.visible
    setOverlayVisible(() => visible)
    setGeometry(() =>
      visible ? toGeometry(event?.titlebarAreaRect ?? current.getTitlebarAreaRect()) : null
    )
  }

  function onGeometryChange(event: WindowControlsOverlayEvent) {
    updateOverlay(event)
  }

  onSettled(() => {
    if (typeof window === 'undefined') return
    setMac(() => isMacPlatform())
    mediaQuery = window.matchMedia('(max-width: 767px)')
    updateMobile()
    mediaQuery.addEventListener?.('change', updateMobile)

    overlay = (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlayLike })
      .windowControlsOverlay
    updateOverlay()
    overlay?.addEventListener('geometrychange', onGeometryChange)
  })

  onCleanup(() => {
    mediaQuery?.removeEventListener?.('change', updateMobile)
    overlay?.removeEventListener('geometrychange', onGeometryChange)
  })

  const metrics = createMemo(() =>
    windowChromeMetrics({
      native: native(),
      mac: mac(),
      mobile: mobile(),
      overlayVisible: overlayVisible(),
      geometry: geometry()
    })
  )

  createEffect(native, () => untrack(updateOverlay), { defer: true })

  const style = createMemo(() => ({
    '--salp-app-toolbar-height': metrics().heightCss,
    '--salp-native-mac-inset': metrics().nativeMacInsetCss,
    ...windowChromeGeometryStyle(geometry())
  }))

  return {
    style
  }
}

let sharedWindowChrome: ReturnType<typeof createWindowChrome> | undefined

/**
 * One client-wide source of truth for the titlebar height and WCO geometry.
 * The IDE root creates it first; AppMenu consumes that same reactive state.
 */
export function useWindowChrome(options: WindowChromeOptions = {}) {
  if (!sharedWindowChrome) {
    sharedWindowChrome = createWindowChrome(options)
  }
  return sharedWindowChrome
}
