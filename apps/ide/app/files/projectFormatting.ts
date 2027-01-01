import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { isFormattableDocumentPath } from '~/language/client/documentPathKinds'

/** Formats a file's text; text it cannot format comes back unchanged. */
type TextFormatter = (path: string, source: string) => Promise<string>

/**
 * Formats text the app writes itself the way `salp fmt` does, with the
 * project's `salp.format.indent`. The config is read once, on the first file that
 * needs it, so make one formatter per write. Never fails: a file is written
 * as it is rather than not at all.
 */
export function projectFormatter(fs: Pick<ProjectFileSystem, 'readText'>): TextFormatter {
  let config: Promise<string | undefined> | undefined
  return async (path, source) => {
    if (!source || !isFormattableDocumentPath(path)) return source
    try {
      config ??= fs.readText('config.json').catch(() => undefined)
      const { formatSource } = await import('@salplabs/ide-runtime/browser/shell')
      return (await formatSource({ path, source, config: await config })) ?? source
    } catch {
      return source
    }
  }
}
