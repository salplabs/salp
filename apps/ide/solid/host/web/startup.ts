import {
  dataServerFromQuery,
  followDataServer,
  prebootLastWebProject
} from '@salplabs/ide-runtime/browser/hub'
import { isStaleChunkError } from '../../staleChunk'

export const kind = 'web'
export function startHost() {
  // First, so no worker starts with the stored data.
  const dataServer = dataServerFromQuery(location.search)
  const unfollow = dataServer && followDataServer(dataServer, () => location.reload())
  try {
    prebootLastWebProject(localStorage.getItem('salp-last-workspace-id'))
  } catch {
    // Ignore restricted storage environments.
  }
  window.addEventListener('vite:preloadError', recoverStaleChunk)
  import.meta.hot?.dispose(() => {
    window.removeEventListener('vite:preloadError', recoverStaleChunk)
    if (unfollow) unfollow()
  })
}

// Reload a stale deployment only once. Propagate application errors.
function recoverStaleChunk(event: Event) {
  if (!isStaleChunkError((event as Event & { payload?: unknown }).payload)) return
  const key = 'salp-preload-error-reload'
  try {
    const last = Number(sessionStorage.getItem(key) ?? 0)
    if (Date.now() - last < 10_000) return
    sessionStorage.setItem(key, String(Date.now()))
  } catch {
    return
  }
  event.preventDefault()
  location.reload()
}
