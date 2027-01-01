import { whenSettled } from '~/shared/settled'
import { createEffect, onCleanup } from '@solidjs/signals'
import { installPreferenceTokens } from './preferenceTokens'

import type { ThemeDocument } from '@salplabs/ide-runtime/protocol'

type ApplicationDependencies = {
  editor: {
    readonly colorMode: 'light' | 'dark'
    readonly theme: ThemeDocument | null
  }
}

function oklchToRgb(value: string) {
  const match = value.match(
    /^oklch\(\s*([\d.]+%?)\s+([\d.]+%?)\s+([\d.]+|none)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i
  )
  if (!match) return null

  const lightnessText = match[1]!
  const chromaText = match[2]!
  const hueText = match[3]!
  const lightness = lightnessText.endsWith('%')
    ? Number.parseFloat(lightnessText) / 100
    : Number.parseFloat(lightnessText)
  const chroma = chromaText.endsWith('%')
    ? Number.parseFloat(chromaText) / 250
    : Number.parseFloat(chromaText)
  const hue = hueText.toLowerCase() === 'none' ? 0 : Number.parseFloat(hueText)
  const alpha = match[4]
    ? match[4].endsWith('%')
      ? Number.parseFloat(match[4]) / 100
      : Number.parseFloat(match[4])
    : 1
  const radians = (hue * Math.PI) / 180
  const a = chroma * Math.cos(radians)
  const b = chroma * Math.sin(radians)
  const l = lightness + 0.3963377774 * a + 0.2158037573 * b
  const m = lightness - 0.1055613458 * a - 0.0638541728 * b
  const s = lightness - 0.0894841775 * a - 1.291485548 * b
  const toLinear = (channel: number) => channel ** 3
  const red = 4.0767416621 * toLinear(l) - 3.3077115913 * toLinear(m) + 0.2309699292 * toLinear(s)
  const green =
    -1.2684380046 * toLinear(l) + 2.6097574011 * toLinear(m) - 0.3413193965 * toLinear(s)
  const blue = -0.0041960863 * toLinear(l) - 0.7034186147 * toLinear(m) + 1.707614701 * toLinear(s)
  const toSrgb = (channel: number) => {
    const clamped = Math.max(0, Math.min(1, channel))
    return Math.round(
      (clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055) * 255
    )
  }
  return alpha < 1
    ? `rgba(${toSrgb(red)}, ${toSrgb(green)}, ${toSrgb(blue)}, ${alpha})`
    : `rgb(${toSrgb(red)}, ${toSrgb(green)}, ${toSrgb(blue)})`
}

/** Browser chrome accepts concrete sRGB colors, including when the theme uses OKLCH. */
function syncThemeColor(mode: 'light' | 'dark') {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) return
  meta.content = mode === 'light' ? '#ffffff' : '#181a1e'
  if (!document.body) return
  const rootStyle = getComputedStyle(document.documentElement)
  const bodyBackground = getComputedStyle(document.body).backgroundColor
  const rootBackground = rootStyle.backgroundColor
  const background =
    bodyBackground && bodyBackground !== 'rgba(0, 0, 0, 0)'
      ? bodyBackground
      : rootBackground && rootBackground !== 'rgba(0, 0, 0, 0)'
        ? rootBackground
        : rootStyle.getPropertyValue('--salp-surface').trim()
  if (!background) return
  // Concrete colors (`rgb(...)`, `rgba(...)`, `oklch(...)`, `#hex`) do not need a
  // DOM probe, avoiding a forced synchronous style recalculation during startup.
  if (/^(rgba?|oklch)\(|^#[0-9a-f]{3,8}$/i.test(background)) {
    meta.content = oklchToRgb(background) ?? background
    return
  }
  const probe = document.createElement('span')
  probe.style.color = background
  probe.style.position = 'fixed'
  probe.style.visibility = 'hidden'
  document.body.appendChild(probe)
  const color = getComputedStyle(probe).color || background
  meta.content = oklchToRgb(color) ?? color
  probe.remove()
}

export function useApplicationTheme(app: ApplicationDependencies) {
  onCleanup(installPreferenceTokens())
  let themeTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => {
    if (themeTimer !== undefined) clearTimeout(themeTimer)
  })
  createEffect(
    () => [app.editor.colorMode, app.editor.theme] as const,
    ([mode]) => {
      if (themeTimer !== undefined) clearTimeout(themeTimer)
      // Defer off the synchronous startup mount frame so computed style reads never stall paint.
      themeTimer = setTimeout(() => {
        themeTimer = undefined
        void whenSettled(() => syncThemeColor(mode))
      }, 0)
    }
  )
}
