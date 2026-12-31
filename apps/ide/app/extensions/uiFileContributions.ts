import type { UiExtensionHost } from '@salplabs/ide-extension-api'

/**
 * The UI extension host whose file actions and openers the Explorer and file
 * opening consult. The workbench session binds it once extensions exist.
 */
let runtime: UiExtensionHost | null = null

export function bindUiFileContributions(next: UiExtensionHost) {
  runtime = next
  return () => {
    if (runtime === next) runtime = null
  }
}

export const isExtensionOpener = (id: string) => id.startsWith('extension.')

export const extensionFileActions = (path: string) => runtime?.fileActionsFor(path) ?? []
export const runExtensionFileAction = (id: string, path: string) =>
  runtime?.runFileAction(id, path) ?? Promise.resolve(false)
export const extensionFileOpeners = (path: string) => runtime?.fileOpenersFor(path) ?? []
export const extensionDefaultOpener = (path: string) => runtime?.defaultFileOpener(path) ?? null
export const openWithExtension = (id: string, path: string) =>
  runtime?.openFile(id, path) ?? Promise.resolve(false)
