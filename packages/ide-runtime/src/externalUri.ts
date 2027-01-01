import { detectRuntimeKind } from './runtimeKind'

/**
 * Open a URI outside the IDE: Minecraft deep links, web pages, or system
 * settings panes. The desktop app routes it through the native opener, whose
 * capability scope lists the allowed schemes; browsers navigate to it.
 */
export async function openExternalUri(uri: string): Promise<void> {
  if (detectRuntimeKind() === 'tauri') {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(uri)
    return
  }

  if (typeof window === 'undefined') {
    throw new Error('Links can only be opened in a browser or desktop app')
  }
  // Web pages open beside the IDE; deep links (minecraft:, settings panes) replace
  // the current page, which hands off to the registered app.
  if (/^https?:/i.test(uri)) {
    window.open(uri, '_blank', 'noopener,noreferrer')
    return
  }
  window.location.assign(uri)
}

/** Open documentation without replacing the active workspace. */
export async function openDocumentationUrl(url: string): Promise<void> {
  const destination = new URL(url)
  if (destination.protocol !== 'https:') throw new Error('Documentation links must use HTTPS')
  if (typeof window === 'undefined' && detectRuntimeKind() !== 'tauri')
    throw new Error('Documentation requires a browser or desktop app')
  return openExternalUri(destination.href)
}
