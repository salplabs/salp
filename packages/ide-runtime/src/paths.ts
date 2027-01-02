/** Normalize project-relative paths to posix segments without leading/trailing slashes. */
export function normalizeProjectPath(path: string): string {
  const parts = path
    .replace(/\\/g, '/')
    .split('/')
    .filter(part => part.length > 0 && part !== '.')
  if (parts.some(part => part === '..')) {
    throw new Error(`Path escapes project root: ${path}`)
  }
  return parts.join('/')
}

export function joinProjectPath(...parts: Array<string | undefined | null>): string {
  return normalizeProjectPath(parts.filter(Boolean).join('/'))
}

export function splitProjectPath(path: string): string[] {
  const normalized = normalizeProjectPath(path)
  return normalized ? normalized.split('/') : []
}

export function parentProjectPath(path: string): string {
  const parts = splitProjectPath(path)
  parts.pop()
  return parts.join('/')
}

export function entryName(path: string): string {
  const parts = splitProjectPath(path)
  return parts[parts.length - 1] ?? path
}

/** True when `path` is `ancestor` or nested under it. */
export function isProjectPathEqualOrUnder(path: string, ancestor: string): boolean {
  const normalizedPath = normalizeProjectPath(path)
  const normalizedAncestor = normalizeProjectPath(ancestor)
  if (!normalizedAncestor) {
    return true
  }
  return (
    normalizedPath === normalizedAncestor || normalizedPath.startsWith(`${normalizedAncestor}/`)
  )
}

/**
 * Destination path when moving `from` into directory `destDir` (empty = project root).
 * Returns null when the move is a no-op or would nest a folder into itself.
 */
export function moveTargetPath(from: string, destDir: string): string | null {
  const source = normalizeProjectPath(from)
  const dest = normalizeProjectPath(destDir)
  if (!source) {
    return null
  }
  if (isProjectPathEqualOrUnder(dest, source)) {
    return null
  }
  const name = entryName(source)
  const to = dest ? joinProjectPath(dest, name) : name
  if (to === source) {
    return null
  }
  return to
}

/**
 * Whether `name` is a Windows device name (`CON`, `nul.json`, `COM1 .log`),
 * which Windows cannot store as a file or folder. The mirror of
 * `salp_export::is_windows_device_name`, which archives and the scaffold
 * enforce. COM and LPT also reserve the superscript digits ¹, ² and ³.
 */
export function isWindowsDeviceName(name: string): boolean {
  return /^(con|prn|aux|nul|(?:com|lpt)[1-9¹²³])$/i.test(name.split('.')[0]!.trimEnd())
}

/** Why one file or folder name cannot be stored on Windows, or null. */
export function windowsNameError(name: string): string | null {
  if (isWindowsDeviceName(name)) return `“${name}” is reserved by Windows. Choose another name.`
  if (/[. ]$/.test(name)) return 'A name cannot end with a dot or a space.'
  return null
}

/**
 * `name` as one folder name every system stores: characters Windows forbids
 * become `_`, surrounding dots and spaces go, and a device name gains a
 * leading `_` (Windows reads the stem before the first dot). `fallback` when
 * nothing is left.
 */
export function portableFolderName(name: string, fallback: string): string {
  const folder = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '')
  if (!folder) return fallback
  return isWindowsDeviceName(folder) ? `_${folder}` : folder
}

const TEXT_FILE = /\.(?:json|jsonc|lang|mcfunction|txt|md|markdown|js|material|fragment|vertex)$/i

/** Pack files read and written as text rather than bytes. */
export function isTextFilePath(path: string): boolean {
  return TEXT_FILE.test(path)
}
