export type McStructurePathOptions = {
  /** Configured behavior-pack root, e.g. `BP` or `packs/my_bp`. */
  behaviorPackRoot?: string
}

/** Validate the project-relative structure path before a web or native write. */
export function validateMcstructurePath(
  path: string,
  options: McStructurePathOptions = {}
): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  const segments = normalized.split('/')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    segments.some(segment => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('Structure paths must be relative and may not escape the project.')
  }
  if (!/\.mcstructure$/i.test(normalized)) {
    throw new Error('Structure paths must end in .mcstructure.')
  }
  const root = options.behaviorPackRoot
    ?.replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
  const structuresPrefix = root ? `${root}/structures/` : 'structures/'
  if (!normalized.toLowerCase().startsWith(structuresPrefix.toLowerCase())) {
    throw new Error(`Structure files must live below ${structuresPrefix}`)
  }
  return normalized
}
