import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, preview } from 'vite-plus'
import { webWasmPreview } from '../build/webWasm.ts'

const root = resolve(import.meta.dirname, '..')
export const option = name =>
  process.argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3)

/** Serve the comparison build first, then the supplied or temporary current build. */
export async function withPreviews({ dist, against }, measure) {
  await using output = dist ? null : await mkdtempDisposable(join(tmpdir(), 'salp-ui-bench-'))
  const current = dist ? resolve(dist) : output.path
  if (output)
    await build({
      root,
      configFile: join(root, 'vite.config.ts'),
      logLevel: 'error',
      build: { outDir: current, emptyOutDir: true }
    })

  const folders = against ? [resolve(against), current] : [current]
  await using servers = new AsyncDisposableStack()
  // Wait for both starts so a late server also closes if the other one fails.
  const started = await Promise.allSettled(
    folders.map(async outDir => {
      const server = await preview({
        root,
        configFile: false,
        logLevel: 'error',
        plugins: [webWasmPreview()],
        build: { outDir },
        preview: { host: '127.0.0.1', port: 0 }
      })
      servers.defer(() => server.close())
      return server
    })
  )
  const failed = started.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  return await measure(
    started.map(result => result.value),
    folders
  )
}
