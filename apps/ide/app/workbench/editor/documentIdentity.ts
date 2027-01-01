/** Normalize separators without conflating case-distinct authored paths.
 * Host adapters must resolve filesystem aliases before returning a path. */
export function normalizeDocumentPath(path: string): string {
  const plain = path.includes('\\') ? path.replaceAll('\\', '/') : path
  return plain.startsWith('./') ? plain.slice(2) : plain
}

/** Lowercase lookup key for asset caches, Bedrock catalogs, and feature merges. */
export function normalizeAssetPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .toLowerCase()
}

/** Convert a host-listed path beneath this project to the editor's project-relative identity. */
export function projectRelativeDocumentPath(path: string, projectPath: string): string {
  const candidate = normalizeDocumentPath(path).replace(/\/+$/, '')
  const root = normalizeDocumentPath(projectPath).replace(/\/+$/, '')
  return root && candidate.startsWith(`${root}/`) ? candidate.slice(root.length + 1) : candidate
}

/** Compare document paths without treating equivalent editor paths as different documents. */
export function sameDocumentPath(
  left: string | null | undefined,
  right: string | null | undefined
): boolean {
  return Boolean(left && right && normalizeDocumentPath(left) === normalizeDocumentPath(right))
}

/** Return the descendant suffix when `path` is the same document or below `ancestor`. */
export function documentPathSuffix(path: string, ancestor: string): string | null {
  const normalizedPath = normalizeDocumentPath(path)
  const normalizedAncestor = normalizeDocumentPath(ancestor)
  if (!normalizedPath || !normalizedAncestor) return null

  if (normalizedPath === normalizedAncestor) return ''
  if (!normalizedPath.startsWith(`${normalizedAncestor}/`)) return null

  const pathParts = normalizeDocumentPath(path).split('/')
  const ancestorParts = normalizeDocumentPath(ancestor).split('/')
  return `/${pathParts.slice(ancestorParts.length).join('/')}`
}
