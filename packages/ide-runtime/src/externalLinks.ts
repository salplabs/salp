import { detectRuntimeKind } from './runtimeKind'

/** Open documentation without replacing the active workspace. */
export async function openDocumentationUrl(url: string): Promise<void> {
  const destination = new URL(url)
  if (destination.protocol !== 'https:') throw new Error('Documentation links must use HTTPS')
  if (detectRuntimeKind() === 'tauri') {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(destination.href)
    return
  }
  if (typeof window === 'undefined')
    throw new Error('Documentation requires a browser or desktop app')
  window.open(destination.href, '_blank', 'noopener,noreferrer')
}
