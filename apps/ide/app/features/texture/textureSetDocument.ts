import { expandHexDigits } from '@salplabs/editor-texture'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { resolvePreviewTexturePath, type PreviewAssetStore } from '~/workbench/preview/assetStore'

type TextureSetLayer = {
  value: unknown
  kind: 'reference' | 'uniform'
}

export type TextureSetDocument = {
  formatVersion: string | null
  layers: Record<string, TextureSetLayer>
  diagnostics: Array<{
    code: string
    instancePath: string
    message: string
    help: string
  }>
}

/** Compare JSON-compatible texture-set values without considering formatting. */
export function sameTextureSetValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left === 'string' && typeof right === 'string') {
    const normalize = (value: string): string => {
      const trimmed = value.trim()
      const match = trimmed.match(/^#([0-9a-f]{3,8})$/i)
      if (!match) return trimmed
      return `#${expandHexDigits(match[1]!).toLowerCase()}`
    }
    return normalize(left) === normalize(right)
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => sameTextureSetValue(value, right[index]))
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const leftRecord = left as Record<string, unknown>
    const rightRecord = right as Record<string, unknown>
    const leftKeys = Object.keys(leftRecord)
    const rightKeys = Object.keys(rightRecord)
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        key =>
          Object.prototype.hasOwnProperty.call(rightRecord, key) &&
          sameTextureSetValue(leftRecord[key], rightRecord[key])
      )
    )
  }
  return false
}

/** Resolve a texture-set reference with the shared preview asset resolver. */
export async function resolveTextureSetReferencePath(
  reference: string,
  textureSetPath: string,
  assetStore?: PreviewAssetStore,
  readBytes?: (path: string) => Promise<Uint8Array>
): Promise<string | null> {
  const normalizedPath = normalizeDocumentPath(textureSetPath)
  const slash = normalizedPath.lastIndexOf('/')
  const directory = slash >= 0 ? normalizedPath.slice(0, slash) : ''
  const preferredPath = !reference.includes('/') && directory ? `${directory}/${reference}` : null
  if (assetStore) {
    const resolved = await assetStore.resolveAssetReference(
      reference,
      textureSetPath,
      preferredPath
    )
    if (!resolved) return null
    resolved.release()
    return resolved.resolvedPath
  }
  if (!readBytes) return null
  return resolvePreviewTexturePath({ readBytes }, reference, textureSetPath, preferredPath)
}

export const textureSetFields: readonly string[] = [
  'color',
  'color_unlit',
  'normal',
  'heightmap',
  'metalness',
  'emissive',
  'roughness',
  'metalness_emissive_roughness',
  'metalness_emissive_roughness_subsurface'
]

export const normalizeParsedDocument = (parsed: unknown): TextureSetDocument | null => {
  if (!parsed || typeof parsed !== 'object') return null
  const value = parsed as Record<string, unknown>
  if (value.layers && typeof value.layers === 'object' && !Array.isArray(value.layers)) {
    return parsed as TextureSetDocument
  }
  const root = value['minecraft:texture_set']
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null
  const layers = Object.fromEntries(
    Object.entries(root as Record<string, unknown>)
      .filter(([name]) => textureSetFields.includes(name))
      .map(([name, layerValue]) => [
        name,
        {
          value: layerValue,
          kind:
            typeof layerValue === 'string' && !layerValue.trimStart().startsWith('#')
              ? 'reference'
              : 'uniform'
        }
      ])
  ) as TextureSetDocument['layers']
  return {
    formatVersion: typeof value.format_version === 'string' ? value.format_version : null,
    layers,
    diagnostics: []
  }
}

export const references = (document: TextureSetDocument | null) =>
  Object.entries(document?.layers ?? {}).flatMap(([name, layer]) =>
    layer.kind === 'reference' && typeof layer.value === 'string'
      ? [{ name, reference: layer.value }]
      : []
  )
