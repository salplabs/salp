export const ATTACHMENT_PREFIX = '__agent_attachments__/'

/** Keep the original name as metadata and a tool-safe leaf for extension-based codecs. */
export function attachmentPath(name: string): string {
  const encoded = encodeURIComponent(name).replace(/\./g, '%2E')
  const extension = /\.([a-z0-9]+)\s*$/i.exec(name)?.[1]
  return `${ATTACHMENT_PREFIX}${crypto.randomUUID()}/${encoded}/file${extension ? `.${extension}` : ''}`
}

export function attachmentName(path: string): string | null {
  if (!path.startsWith(ATTACHMENT_PREFIX)) return null
  const parts = path.split('/')
  // Older paths stored the filename directly after the identity.
  if (parts.length !== 4) return parts.at(-1)!
  const name = parts[2]!
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}
