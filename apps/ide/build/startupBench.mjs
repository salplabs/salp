#!/usr/bin/env node
/**
 * Serve the built IDE on loopback and print the URL for inspecting
 * window.__salpStartupScoreboard() in DevTools.
 *
 *   node apps/ide/build/startupBench.mjs [--dist apps/ide/dist] [--port 0]
 */
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json'
}

function startDistServer(distDir, port = 0) {
  const root = resolve(distDir)
  const server = createServer((req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0] ?? '/'
    const rel = normalize(rawPath === '/' ? '/index.html' : rawPath).replace(/^(\.\.[/\\])+/, '')
    let filePath = join(root, rel)
    if (existsSync(filePath) && statSync(filePath).isDirectory()) {
      filePath = join(filePath, 'index.html')
    }
    if (!existsSync(filePath)) {
      filePath = join(root, 'index.html')
    }
    const type = MIME[extname(filePath)] ?? 'application/octet-stream'
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': filePath.includes('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache'
    })
    createReadStream(filePath).pipe(res)
  })
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const address = server.address()
      resolvePromise({
        server,
        url: `http://127.0.0.1:${address.port}/`
      })
    })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  const distIdx = args.indexOf('--dist')
  const portIdx = args.indexOf('--port')
  const distDir = distIdx >= 0 ? args[distIdx + 1] : resolve(import.meta.dirname, '../dist')
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 0
  if (!existsSync(distDir)) {
    console.error(`Dist directory not found: ${distDir}. Run \`pnpm -C apps/ide build\` first.`)
    process.exit(1)
  }
  const { url } = await startDistServer(distDir, port)
  console.log(`Serving ${distDir} at ${url}`)
  console.log('Inspect window.__salpStartupScoreboard() in DevTools or via CDP.')
}
