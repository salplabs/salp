#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ICONS = resolve(import.meta.dirname, '../src-tauri/icons')
function hasTool(tool) {
  return (process.env.PATH ?? '').split(delimiter).some(directory => {
    const path = join(directory, tool)
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
}

export function iconCommands(source, output, work) {
  const canvas = join(work, 'icon.png'),
    iconset = join(work, 'icon.iconset')
  const commands = [
    ['sips', ['--resampleHeightWidth', '824', '824', source, '--out', join(work, 'body.png')]],
    ['sips', ['--padToHeightWidth', '1024', '1024', join(work, 'body.png'), '--out', canvas]]
  ]
  // macOS's legacy .icns grid uses a 1024px canvas with an 824px icon body.
  for (const size of [16, 32, 128, 256, 512]) {
    commands.push([
      'sips',
      ['--resampleWidth', String(size), canvas, '--out', join(iconset, `icon_${size}x${size}.png`)]
    ])
    commands.push([
      'sips',
      [
        '--resampleWidth',
        String(size * 2),
        canvas,
        '--out',
        join(iconset, `icon_${size}x${size}@2x.png`)
      ]
    ])
  }
  commands.push(['iconutil', ['--convert', 'icns', '--output', output, iconset]])
  return commands
}

export function generateMacosIcon({
  source = join(ICONS, 'icon.png'),
  output = join(ICONS, 'icon.icns'),
  platform = process.platform,
  toolAvailable = hasTool,
  execute = spawnSync
} = {}) {
  if (platform !== 'darwin')
    throw new Error('generate:macos-icon requires macOS (sips and iconutil).')
  for (const tool of ['sips', 'iconutil'])
    if (!toolAvailable(tool)) throw new Error(`Missing required macOS tool: ${tool}`)
  if (!existsSync(source) || !statSync(source).isFile())
    throw new Error(`Missing Tauri source icon: ${source}`)
  const work = mkdtempSync(join(tmpdir(), 'salp-macos-icon-'))
  try {
    mkdirSync(join(work, 'icon.iconset'))
    for (const [command, args] of iconCommands(source, output, work)) {
      const result = execute(command, args, { stdio: ['ignore', 'ignore', 'inherit'] })
      if (result.error) throw result.error
      if (result.status !== 0)
        throw new Error(`${command} exited with ${result.status ?? result.signal}`)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return output
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const source = process.argv[2] ? resolve(process.argv[2]) : join(ICONS, 'icon.png')
    const output = process.argv[3] ? resolve(process.argv[3]) : join(ICONS, 'icon.icns')
    generateMacosIcon({ source, output })
    console.log(`Generated ${output} from ${source}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
