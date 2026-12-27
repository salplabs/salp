/** Shared Biome asset path helpers. */

export function normalizeDocumentPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function normalizeAssetPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .toLowerCase()
}
