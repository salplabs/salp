import type { Positions } from './controllerCanvas'

export const CONTROLLER_LAYOUT = 'salp/controller-layouts.json'
export type Layouts = Record<string, Positions>

export function readLayouts(text: string): Layouts | null {
  if (!text.trim()) return {}
  try {
    const data = JSON.parse(text)
    if (
      data?.version !== 1 ||
      !data.layouts ||
      typeof data.layouts !== 'object' ||
      Array.isArray(data.layouts)
    )
      return null
    for (const positions of Object.values(data.layouts as Layouts)) {
      if (!positions || typeof positions !== 'object' || Array.isArray(positions)) return null
      for (const point of Object.values(positions))
        if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) return null
    }
    return data.layouts
  } catch {
    return null
  }
}

export function writeLayout(text: string, key: string, positions: Positions) {
  const layouts = readLayouts(text)
  if (!layouts) throw new Error('Repair salp/controller-layouts.json before saving card positions.')
  return JSON.stringify({ version: 1, layouts: { ...layouts, [key]: positions } }, null, 2) + '\n'
}
