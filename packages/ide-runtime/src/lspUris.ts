/** Pure URI helpers shared by web and Tauri LSP hosts. */

export function normalizeRootUri(rootUri: string): string {
  // Only strip a trailing slash; keep `?` in path segments (valid in file names).
  return rootUri.replace(/\/+$/, '') || rootUri
}

function encodePathSegment(segment: string): string {
  return (
    encodeURIComponent(segment)
      .replace(/%2F/gi, '/')
      // Keep Windows drive letters readable (`C:`).
      .replace(/%3A/gi, ':')
  )
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function splitUriPath(uri: string): { path: string } | null {
  const match = /^file:\/{2,3}(.*)$/i.exec(uri)
  if (!match) {
    return null
  }
  return { path: match[1] ?? '' }
}

function pathSegments(path: string): string[] {
  return path.split('/').filter(part => part.length > 0)
}

export function joinWorkspaceUri(rootUri: string, relativePath: string): string {
  const root = normalizeRootUri(rootUri)
  const relative = relativePath.replace(/^\/+/, '').replace(/\\/g, '/')
  if (!relative) {
    return root
  }
  const encoded = relative
    .split('/')
    .filter(part => part.length > 0)
    .map(encodePathSegment)
    .join('/')
  return `${root}/${encoded}`
}

export function relativePathFromWorkspaceUri(rootUri: string, fileUri: string): string | null {
  const root = normalizeRootUri(rootUri)
  const file = fileUri
  if (file === root) {
    return ''
  }
  // Nearly every file is plainly below the root. The server names one with each key.
  if (file.startsWith(root) && file[root.length] === '/') {
    const path = file.slice(root.length + 1)
    if (path && !/%|\\|\/(?:\/|$)|^\//.test(path)) return path
  }

  const rootParts = splitUriPath(root)
  const fileParts = splitUriPath(file)
  if (rootParts && fileParts) {
    const rootSegs = pathSegments(rootParts.path).map(decodePathSegment)
    const fileSegs = pathSegments(fileParts.path).map(decodePathSegment)
    if (fileSegs.length < rootSegs.length) {
      return null
    }
    for (let i = 0; i < rootSegs.length; i += 1) {
      if (rootSegs[i] !== fileSegs[i]) {
        return null
      }
    }
    return fileSegs.slice(rootSegs.length).join('/')
  }

  const prefix = `${root}/`
  if (file.startsWith(prefix)) {
    return file.slice(prefix.length).replace(/\\/g, '/')
  }
  return null
}

export function createVirtualWorkspaceRootUri(projectId: string): string {
  const safe = encodeURIComponent(projectId)
  return `file:///salp/workspace/${safe}`
}

export function createNativeWorkspaceRootUri(absolutePath: string): string {
  const normalized = absolutePath.replace(/\\/g, '/')
  const segments = pathSegments(normalized).map(encodePathSegment)
  // Always emit `file:///` + absolute path segments (POSIX and Windows).
  return `file:///${segments.join('/')}`
}
