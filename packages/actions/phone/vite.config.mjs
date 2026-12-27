import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  appType: 'mpa',
  build: { rollupOptions: { input: fileURLToPath(new URL('phone.html', import.meta.url)) } }
})
