import type { GeometryEntry } from './parseGeometry'

/** Whether a Bedrock geometry contains cubes or supported mesh data to draw. */
export function hasRenderableGeometry(geo: GeometryEntry): boolean {
  return (geo.bones ?? []).some(bone => {
    if (!bone || typeof bone !== 'object') return false
    const data = bone as { cubes?: unknown; poly_mesh?: unknown }
    if (data.poly_mesh && typeof data.poly_mesh === 'object') return true
    if (!Array.isArray(data.cubes)) return false
    return data.cubes.some(cube => {
      if (!cube || typeof cube !== 'object') return false
      const size = (cube as { size?: unknown }).size
      if (!Array.isArray(size) || size.length < 3) return false
      const dims = size.slice(0, 3).map(Number)
      // Cross/plant planes use a zero-thickness axis; require two positive extents.
      return dims.every(Number.isFinite) && dims.filter(value => value > 0).length >= 2
    })
  })
}

/** Locator-only Bedrock geometries are valid attachment targets without meshes. */
export function hasPreviewableGeometry(geo: GeometryEntry): boolean {
  if (hasRenderableGeometry(geo)) return true
  return (geo.bones ?? []).some(bone => {
    if (!bone || typeof bone !== 'object' || Array.isArray(bone)) return false
    const locators = (bone as { locators?: unknown }).locators
    return (
      !!locators &&
      typeof locators === 'object' &&
      !Array.isArray(locators) &&
      Object.keys(locators as Record<string, unknown>).length > 0
    )
  })
}

export function locatorOnlyWarning(geo: GeometryEntry): string | null {
  return hasRenderableGeometry(geo)
    ? null
    : 'No renderable cubes or meshes; showing locator-only geometry.'
}
