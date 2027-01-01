import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite-plus'
import { expect, it } from 'vite-plus/test'

// The view imports FormDocument as a type. Bundle both public entries independently.
it.each([
  ['view/index.ts', 19.8],
  ['index.ts', 31]
] as const)(
  'limits the compressed size of %s',
  async (entry, limit) => {
    const output = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        lib: {
          entry: fileURLToPath(new URL(entry, import.meta.url)),
          formats: ['es'],
          fileName: 'index'
        },
        rollupOptions: { external: /^@salplabs\/(pegea|ui)/ },
        minify: true
      }
    })
    const [{ output: chunks }] = output as unknown as [{ output: { code?: string }[] }]
    const kilobytes = gzipSync(chunks.map(({ code = '' }) => code).join('')).length / 1024
    console.log(`Form ${entry}: ${kilobytes.toFixed(1)} KB compressed`)
    expect(kilobytes).toBeGreaterThan(5)
    expect(kilobytes).toBeLessThan(limit)
  },
  60_000
)
