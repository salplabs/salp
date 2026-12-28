import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite-plus'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  server: { port: 5199, host: true },
  build: { outDir: '../dist/demo', emptyOutDir: true, target: 'es2023' }
})
