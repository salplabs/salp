import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite-plus'

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
export const entries = Object.fromEntries(
  Object.entries(manifest.exports).map(([name, value]) => [name.slice(2), value])
)
// Group by backend, keeping the fallback separate. Shared device and guide
// code gets its own chunk so importing either backend never imports the other.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: {
    minify: true,
    rollupOptions: {
      input: { ...entries, scene: '../scene/src/index.ts' },
      preserveEntrySignatures: 'strict',
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'surface',
              test: /\/pyrosome\/src\/(device|program|ground|primitive|entityUniforms|fallback|spriteTextures|target)\.ts$/,
              priority: 10
            },
            {
              name: 'core',
              test: /\/pyrosome\/src\/(orbit|image|pose|spatial|entity|world|blockUv|billboards)\.ts$/,
              priority: 5
            },
            { name: 'previews', test: /\/pyrosome\/src\/(material|materialShader|tiles)\.ts$/ },
            { name: 'webgpu', test: /\/pyrosome\/src\/(gpu|entityGpu|worldGpu)\.ts$/ },
            { name: 'webgl', test: /\/pyrosome\/src\/(gl|entityGl|worldGl)\.ts$/ }
          ]
        }
      }
    }
  }
})
