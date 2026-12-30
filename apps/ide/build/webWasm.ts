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
