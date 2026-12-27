#!/usr/bin/env node
/** Inspect the actual packaged app's embedded offline notices and bundled resources. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { isMain, ROOT } from './commands.mjs'
import { sha256 } from './license-notices.mjs'

export function auditDesktopNotices({
  app,
  frontend = join(ROOT, 'target/desktop-frontend'),
  root = ROOT,
  readEmbedded
} = {}) {
  if (!app || !app.endsWith('.app')) throw new Error('A built macOS .app path is required')
  const directory = resolve(app)
  const executableName = execFileSync(
    'plutil',
    ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', join(directory, 'Contents/Info.plist')],
    { encoding: 'utf8' }
  ).trim()
  if (basename(executableName) !== executableName)
    throw new Error('Invalid packaged executable metadata')
  const executable = join(directory, 'Contents/MacOS', executableName)
  const appVersion = execFileSync(
    'plutil',
    [
      '-extract',
      'CFBundleShortVersionString',
      'raw',
      '-o',
      '-',
      join(directory, 'Contents/Info.plist')
    ],
    { encoding: 'utf8' }
  ).trim()
  if (!existsSync(executable)) throw new Error('Packaged Salp executable is missing')
  const embedded = readEmbedded
    ? readEmbedded(executable)
    : execFileSync(executable, ['--print-bundled-notices'], {
        maxBuffer: 12 * 1024 * 1024,
        timeout: 30000,
        env: {
          ...process.env,
          HTTP_PROXY: 'http://127.0.0.1:1',
          HTTPS_PROXY: 'http://127.0.0.1:1',
          ALL_PROXY: 'http://127.0.0.1:1'
        }
      })
  const staged = readFileSync(join(frontend, 'licenses/notices.json'))
  if (!Buffer.from(embedded).equals(staged))
    throw new Error('Packaged embedded notices differ from the audited staged payload')
  const payload = JSON.parse(staged)
  if (
    payload.version !== 1 ||
    payload.missing.length ||
    !Array.isArray(payload.inventory?.binaries) ||
    !payload.inventory?.packages?.length ||
    payload.inventory.cargoLockSha256 !== sha256(readFileSync(join(root, 'Cargo.lock')))
  )
    throw new Error('Packaged native notice inventory is missing, stale or incomplete')
  const ids = new Set()
  for (const item of payload.notices) {
    if (item.sha256 !== sha256(item.text))
      throw new Error(`Changed packaged notice text: ${item.id}`)
    for (const id of item.components ?? [item.id]) ids.add(id)
  }
  for (const pkg of payload.inventory.packages)
    for (const id of pkg.notices)
      if (!ids.has(id)) throw new Error(`Missing packaged component notice: ${pkg.id}/${id}`)
  const binaries = []
  for (const item of payload.inventory.binaries) {
    if (basename(item.resource) !== item.resource)
      throw new Error('Invalid bundled executable inventory path')
    const file = join(directory, 'Contents/MacOS', item.resource)
    if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0)
      throw new Error(`Missing packaged executable: ${item.resource}`)
    const digest = sha256(readFileSync(file))
    binaries.push({
      name: item.name,
      version: item.version,
      sourceSha256: item.sha256,
      packagedSha256: digest,
      matchesUnmodifiedSource: digest === item.sha256
    })
  }
  for (const name of ['CLAUDE-LICENSE.md', 'NOTICE.txt', 'notices.json', 'host.mjs']) {
    const packaged = join(directory, 'Contents/Resources/agent', name)
    if (
      !existsSync(packaged) ||
      !readFileSync(packaged).equals(readFileSync(join(root, 'target/agent-host', name)))
    )
      throw new Error(`Missing or changed packaged sidecar resource: ${name}`)
  }
  return {
    version: 1,
    appVersion,
    platform: payload.inventory.target,
    embeddedBytes: staged.length,
    embeddedSha256: sha256(staged),
    uniqueTexts: payload.notices.length,
    componentNotices: ids.size,
    cargoPackages: payload.inventory.packages.length,
    binaries,
    network:
      'Native embedded-asset read completed without starting a webview, backend or sidecars; proxy destinations were deliberately unavailable.'
  }
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: { app: { type: 'string' }, frontend: { type: 'string' }, report: { type: 'string' } }
    })
    const result = auditDesktopNotices(values)
    const text = JSON.stringify(result, null, 2) + '\n'
    if (values.report) writeFileSync(values.report, text)
    console.log(text)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
