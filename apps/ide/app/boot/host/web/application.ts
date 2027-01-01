import { onSettled } from '@solidjs/signals'
import { useToast } from '~/shell/notifications/useToast'

const UPDATE_INTERVAL = 60 * 60 * 1000

/**
 * Runs the app from a stored version, see `serviceWorker.js`. The browser looks for a new one
 * whenever the app opens, and this does for pages that stay open.
 */
export function useHostApplication() {
  onSettled(() => {
    if (!('serviceWorker' in navigator)) return
    const workers = navigator.serviceWorker
    if (!import.meta.env.PROD) {
      void workers
        .getRegistrations()
        .then(registrations =>
          Promise.all(registrations.map(registration => registration.unregister()))
        )
      return
    }
    // The first worker of a page that came from the network has the same version.
    let updates = !!workers.controller
    const onWorker = () => {
      if (updates)
        useToast().add({
          id: 'web-update',
          title: 'New version ready',
          description: 'Salp uses it the next time you open it.',
          icon: 'i-lucide-refresh-cw',
          actions: [{ label: 'Reload', onClick: () => location.reload() }]
        })
      updates = true
    }
    workers.addEventListener('controllerchange', onWorker)
    let registration: ServiceWorkerRegistration | undefined
    workers
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then(result => {
        registration = result
        result.active?.postMessage('salp/clean')
      })
      .catch(cause => console.warn('Salp PWA service worker registration failed', cause))
    // Fails without a connection. The next one finds the update.
    const timer = setInterval(() => void registration?.update().catch(() => {}), UPDATE_INTERVAL)
    return () => {
      workers.removeEventListener('controllerchange', onWorker)
      clearInterval(timer)
    }
  })
}
