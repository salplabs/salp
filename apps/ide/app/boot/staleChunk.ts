/**
 * Whether a `vite:preloadError` payload means a chunk or its CSS could not
 * be loaded, as when a stale web tab references files a new deploy removed.
 *
 * Vite also routes errors from code chained onto a dynamic import through
 * the event (`import(x).then(m => m.f())` runs inside its preload wrapper),
 * so any other payload is an ordinary failure for its caller to handle.
 */
export function isStaleChunkError(payload: unknown): boolean {
  const message = payload instanceof Error ? payload.message : String(payload)
  // Chromium, Firefox, WebKit; a removed chunk answered with the app's HTML
  // (a MIME type error); then Vite's own CSS preload failure.
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|MIME type|Unable to preload CSS/i.test(
    message
  )
}
