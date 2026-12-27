import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { windowChromeGeometryStyle, windowChromeMetrics } from './useWindowChrome'

describe('windowChromeMetrics', () => {
  it('removes the desktop toolbar on mobile', () => {
    expect(
      windowChromeMetrics({ native: false, mac: false, mobile: true, overlayVisible: false })
    ).toEqual({
      heightCss: '0px',
      height: 0,
      nativeMacInsetCss: '0px'
    })
  })

  it('uses the WCO geometry inset for macOS traffic lights', () => {
    expect(
      windowChromeMetrics({
        native: false,
        mac: true,
        mobile: false,
        overlayVisible: true,
        geometry: { x: 0, y: 0, width: 900, height: 33 }
      }).nativeMacInsetCss
    ).toBe('0px')
  })

  it('uses the native toolbar and macOS traffic-light inset', () => {
    expect(
      windowChromeMetrics({ native: true, mac: true, mobile: false, overlayVisible: false })
    ).toEqual({
      heightCss: '40px',
      height: 40,
      nativeMacInsetCss: '78px'
    })
  })

  it('retains native traffic-light geometry when the responsive shell becomes narrow', () => {
    const metrics = windowChromeMetrics({
      native: true,
      mac: true,
      mobile: true,
      overlayVisible: false
    })
    expect(metrics).toEqual({ heightCss: '40px', height: 40, nativeMacInsetCss: '78px' })
    const config = JSON.parse(
      readFileSync(
        new URL('../../../desktop/src-tauri/tauri.macos.conf.json', import.meta.url),
        'utf8'
      )
    )
    const tokens = readFileSync(
      new URL('../../solid/app-shell.tokens.css', import.meta.url),
      'utf8'
    )
    const radius = Number(tokens.match(/--salp-island-radius:\s*(\d+)px/)![1])
    const position = config.app.windows[0].trafficLightPosition
    expect(position.x).toBe(radius)
    // AppKit's measured button center is two points above Tauri's configured y.
    expect(position.y - 2).toBe(metrics.height / 2)
  })

  it('uses the native toolbar without a macOS inset on Windows and Linux', () => {
    expect(
      windowChromeMetrics({ native: true, mac: false, mobile: false, overlayVisible: false })
    ).toEqual({
      heightCss: '40px',
      height: 40,
      nativeMacInsetCss: '0px'
    })
  })

  it('uses WCO geometry when the overlay is visible', () => {
    const geometry = { x: 80, y: 4, width: 900, height: 36 }
    expect(
      windowChromeMetrics({
        native: false,
        mac: false,
        mobile: false,
        overlayVisible: true,
        geometry
      })
    ).toEqual({
      heightCss: 'calc(env(titlebar-area-height, 33px) + 1px)',
      height: 37,
      nativeMacInsetCss: '0px'
    })
    expect(windowChromeGeometryStyle(geometry)).toEqual({
      '--titlebar-area-x': '80px',
      '--titlebar-area-y': '4px',
      '--titlebar-area-width': '900px',
      '--titlebar-area-height': '36px'
    })
  })

  it('uses the compact browser height without WCO', () => {
    expect(
      windowChromeMetrics({ native: false, mac: false, mobile: false, overlayVisible: false })
    ).toEqual({
      heightCss: '40px',
      height: 40,
      nativeMacInsetCss: '0px'
    })
  })
})
