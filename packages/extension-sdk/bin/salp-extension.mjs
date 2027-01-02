#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { buildExtension } from '../src/build.mjs'

const USAGE = 'Usage: salp-extension build <extension-dir> --out <dir>'

export async function run(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' }
    }
  })

  if (values.help) {
    console.log(USAGE)
    return 0
  }

  const [command, sourceDir, ...extra] = positionals
  if (command !== 'build' || !sourceDir || extra.length > 0 || !values.out) {
    console.error(USAGE)
    return 1
  }

  const result = await buildExtension({ sourceDir, outDir: values.out })
  const parts = [`Built ${result.manifest.id}@${result.manifest.version} -> ${result.outDir}`]
  if (result.extensionJsPath) {
    parts.push(
      `extension.js: ${result.extensionJsBytes} B (styles: ${result.stylesBytes} B, icons: ${result.iconCount})`
    )
  }
  if (result.copiedFiles.length) {
    parts.push(`copied: ${result.copiedFiles.length} file(s)`)
  }
  console.log(parts.join(' | '))
  return 0
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))

if (invokedDirectly) {
  run().then(
    code => {
      if (code) process.exitCode = code
    },
    error => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  )
}
