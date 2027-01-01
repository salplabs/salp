import { statSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import type { Plugin } from 'vite'
import { walkFiles } from './files.mjs'

// Give compressed bytes a distinct URL, including in Vite's worker builds.
// The desktop and npm packages still load the original .wasm file.
export function webAssetName({ names }: { names: readonly string[] }) {
  return names.includes('salp_wasm_workspace_bg.wasm')
    ? 'assets/[name]-[hash][extname].gz'
    : 'assets/[name]-[hash][extname]'
}

export function webWasm(): Plugin {
  return {
    name: 'salp-web-wasm',
    apply: 'build',
    enforce: 'post',
    generateBundle(_, bundle) {
      for (const asset of Object.values(bundle)) {
        if (
          asset.type === 'asset' &&
          /\/salp_wasm_workspace_bg-[\w-]+\.wasm\.gz$/.test(asset.fileName)
        ) {
          asset.source = gzipSync(asset.source)
        }
      }
    },
    writeBundle({ dir }) {
      if (!dir) return
      // Cloudflare checks each file on disk, before HTTP compression.
      for (const path of walkFiles(dir)) {
        if (statSync(path).size > 25 * 1024 * 1024)
          this.error(`Cloudflare static asset exceeds 25 MiB: ${path}`)
      }
    }
  }
}

/**
 * The preview server takes the name of the compressed module for an encoding, which the browser
 * then undoes before the app does. The host sends the file as it is, so the preview has to as well.
 */
export function webWasmPreview(): Plugin {
  return {
    name: 'salp-web-wasm-preview',
    configurePreviewServer({ middlewares }) {
      middlewares.use((request, response, next) => {
        if (/\.wasm\.gz(\?|$)/.test(request.url ?? '')) {
          // Otherwise the server would compress it once more.
          request.headers['accept-encoding'] = 'identity'
          const writeHead = response.writeHead.bind(response)
          response.writeHead = (status: number, headers?: any) => {
            const { 'Content-Encoding': _, ...plain } = headers ?? {}
            return writeHead(status, plain)
          }
        }
        next()
      })
    }
  }
}
