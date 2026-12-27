// Runs before CSS or application modules so the saved theme also owns first paint.
;(() => {
  let preference = 'auto'
  try {
    let saved = localStorage.getItem('vueuse-color-scheme')
    if (!saved) {
      const legacy = localStorage.getItem('nuxt-color-mode')
      if (['light', 'dark', 'system'].includes(legacy)) {
        saved = legacy === 'system' ? 'auto' : legacy
        localStorage.setItem('vueuse-color-scheme', saved)
      }
    }
    if (['light', 'dark', 'auto'].includes(saved)) preference = saved
  } catch {
    /* Private profiles can deny storage access. */
  }
  const dark =
    preference === 'dark' ||
    (preference === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.classList.toggle('light', !dark)
  const meta = document.getElementById('salp-theme-color')
  if (meta) meta.content = dark ? '#171717' : '#ffffff'
})()
