/**
 * Resolves a Markdown link target to a project-relative path, or null when it is
 * external, an in-page anchor, or would escape the project root.
 */
export function resolveMarkdownPath(href: string, basePath?: string): string | null {
  const withoutHash = href.split('#')[0]!.split('?')[0]!.replace(/\\/g, '/').trim()
  if (!withoutHash) return null
  if (withoutHash.startsWith('/') || /^[A-Za-z]:/.test(withoutHash)) return null
  if (withoutHash.includes(':') || [...withoutHash].some(char => char.charCodeAt(0) < 32))
    return null

  const parts: string[] = []
  if (basePath && (withoutHash.startsWith('./') || withoutHash.startsWith('../'))) {
    const baseParts = basePath.replace(/\\/g, '/').split('/')
    baseParts.pop()
    for (const part of baseParts) if (part && part !== '.') parts.push(part)
  }

  for (const segment of withoutHash.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (!basePath || !parts.length) return null
      parts.pop()
      continue
    }
    if (segment.toLowerCase() === '.git') return null
    parts.push(segment)
  }
  return parts.length ? parts.join('/') : null
}
