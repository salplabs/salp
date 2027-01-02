#!/usr/bin/env node
/** Prepare frontend artifacts before Tauri starts waiting for its dev server. */
import { createServer } from 'node:net'
import { run } from '../../../.github/scripts/commands.mjs'

/**
 * Build the WASM that the frontend calls synchronously. The engines of the web app are not
 * needed: the desktop app has native ones.
 */
export function prepareModules(runner = run, args = []) {
  for (const script of ['molang/scripts/build-compiler.mjs', 'image-codec/scripts/build.mjs'])
    runner(process.execPath, [`packages/${script}`, ...args])
}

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
  prepareModules(runner)
}

if (import.meta.main) {
  try {
    await prepareDev()
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.exitCode ?? 1
  }
}
