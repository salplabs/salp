import { onSettled } from '@solidjs/signals'

export function useHostApplication() {
  onSettled(() => {
    if (!('serviceWorker' in navigator)) return
    if (!import.meta.env.PROD) {
      void navigator.serviceWorker
        .getRegistrations()
        .then(registrations =>
          Promise.all(registrations.map(registration => registration.unregister()))
        )
      return
    }
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(cause => {
      console.warn('Salp PWA service worker registration failed', cause)
    })
  })
}
