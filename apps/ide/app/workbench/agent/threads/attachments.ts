import type { OpenedFile } from '~/files/openedFiles'
import type { AgentWorkspace } from '../changes/workspace'
import { attachmentPath, ATTACHMENT_PREFIX as PREFIX } from './attachmentPaths'

/** External prompt context stays outside the project and lives for this project session. */
export function createAgentAttachments() {
  const files = new Map<string, OpenedFile>()
  const identities = new Map<string, string>()
  const writable = (path: string) => {
    if (path.startsWith(PREFIX)) throw new Error('Agent attachments are read-only.')
  }
  /** `source` with the attached files readable in it. */
  const wrap = (source: AgentWorkspace): AgentWorkspace => ({
    ...source,
    async readText(path) {
      const file = files.get(path)
      if (!file) return path.startsWith(PREFIX) ? null : source.readText(path)
      const text = new TextDecoder().decode(await file.read())
      return text.includes('\u0000') ? '[binary content omitted]' : text
    },
    async readBytes(path) {
      const file = files.get(path)
      return file
        ? file.read()
        : path.startsWith(PREFIX)
          ? null
          : (source.readBytes?.(path) ?? null)
    },
    async writeText(path, text, expected) {
      writable(path)
      return source.writeText(path, text, expected)
    },
    async writeBytes(path, bytes) {
      writable(path)
      return source.writeBytes(path, bytes)
    },
    async remove(path) {
      writable(path)
      return source.remove(path)
    },
    ...(source.writeImage && {
      writeImage: async (path: string, bytes: Uint8Array, expected?: Uint8Array | null) => {
        writable(path)
        return source.writeImage!(path, bytes, expected)
      }
    }),
    ...(source.writeStructure && {
      writeStructure: async (path: string, bytes: Uint8Array, expected?: Uint8Array | null) => {
        writable(path)
        return source.writeStructure!(path, bytes, expected)
      }
    })
  })
  return {
    wrap,
    /** The bytes of an attached file, for its thumbnail. */
    read: async (path: string) => files.get(path)?.read() ?? null,
    add(file: OpenedFile) {
      const existing = identities.get(file.id)
      if (existing) return existing
      const name = file.name.split(/[\\/]/).pop() || 'Untitled'
      const path = attachmentPath(name)
      files.set(path, file)
      identities.set(file.id, path)
      return path
    },
    clear() {
      files.clear()
      identities.clear()
    }
  }
}
