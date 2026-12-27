#!/usr/bin/env node
/** Prepare frontend artifacts before Tauri starts waiting for its dev server. */
import { createServer } from 'node:net'
import { isMain, run } from './commands.mjs'

export function checkDevPort(port = 3000, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', error => {
      if (error.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Desktop dev port ${port} is already in use. Stop the existing IDE dev server before starting desktop dev.`
          )
        )
      } else reject(error)
    })
    server.listen({ port, host, exclusive: true }, () =>
      server.close(error => (error ? reject(error) : resolve()))
    )
  })
}

export async function prepareDev({ port = 3000, runner = run } = {}) {
  await checkDevPort(port)
  runner('pnpm', ['-C', 'packages/salp-wasm', 'build'])
}

if (isMain(import.meta.url)) {
  try {
    await prepareDev()
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.exitCode ?? 1
  }
}
