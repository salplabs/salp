import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'
import { appBundledBinaries, findOnPath, providerBinary, providerBinaryOrNull } from './binaries'

const posix = process.platform === 'win32' ? it.skip : it
const none = () => []
let root: string
const saved = {
  PATH: process.env.PATH,
  SALP_AGENT_CODEX: process.env.SALP_AGENT_CODEX,
  SALP_AGENT_CLAUDE: process.env.SALP_AGENT_CLAUDE
}

function executable(directory: string, name: string, mode = 0o755) {
  mkdirSync(directory, { recursive: true })
  const path = join(directory, name)
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, mode)
  return path
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salp-binaries-'))
  delete process.env.SALP_AGENT_CODEX
  delete process.env.SALP_AGENT_CLAUDE
})
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

describe('provider binaries', () => {
  posix('finds the first executable on PATH and skips files that cannot run', () => {
    executable(join(root, 'a'), 'claude', 0o644)
    const second = executable(join(root, 'b'), 'claude')
    expect(
      findOnPath(
        'claude',
        ['', join(root, 'missing'), join(root, 'a'), join(root, 'b')].join(delimiter)
      )
    ).toBe(second)
  })

  posix('does not treat a directory as an executable', () => {
    mkdirSync(join(root, 'bin', 'codex'), { recursive: true })
    expect(findOnPath('codex', join(root, 'bin'))).toBeNull()
  })

  it('looks for .exe on Windows only', () => {
    expect(findOnPath('codex', join(root, 'bin'), 'win32')).toBeNull()
  })

  posix('resolves installed CLIs from PATH', () => {
    const codex = executable(join(root, 'bin'), 'codex')
    process.env.PATH = join(root, 'bin')
    expect(providerBinary('codex', none)).toBe(codex)
    expect(providerBinaryOrNull('claude', none)).toBeUndefined()
  })

  it('prefers an explicit override and explains a missing install', () => {
    process.env.PATH = join(root, 'empty')
    expect(() => providerBinary('claude', none)).toThrow('Claude Code is not installed')
    process.env.SALP_AGENT_CLAUDE = '/custom/claude'
    expect(providerBinary('claude')).toBe('/custom/claude')
  })

  posix('finds the Codex embedded in the ChatGPT app and ignores it elsewhere', () => {
    const codex = executable(
      join(root, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin'),
      'codex'
    )
    const applications = [join(root, 'Applications'), join(root, 'missing')]
    expect(appBundledBinaries('codex', 'darwin', root, applications)).toEqual([codex])
    expect(appBundledBinaries('codex', 'linux', root, applications)).toEqual([])
  })

  posix('finds the standalone Windows Codex install and nothing on Linux', () => {
    const codex = executable(join(root, 'Programs/OpenAI/Codex/bin'), 'codex.exe')
    expect(appBundledBinaries('codex', 'win32', root, [], root)).toEqual([codex])
    expect(appBundledBinaries('codex', 'win32', root, [], undefined)).toEqual([])
    expect(appBundledBinaries('codex', 'linux', root, [join(root, 'Applications')], root)).toEqual(
      []
    )
  })

  posix('never falls back to an app-bundled Claude Code', () => {
    executable(
      join(
        root,
        'Library/Application Support/Claude/claude-code/2.1.317/h/claude.app/Contents/MacOS'
      ),
      'claude'
    )
    expect(appBundledBinaries('claude', 'darwin', root, [join(root, 'Applications')])).toEqual([])
  })

  posix('prefers PATH over an app copy and falls back to it when PATH has none', () => {
    const embedded = executable(
      join(root, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin'),
      'codex'
    )
    const onPath = executable(join(root, 'bin'), 'codex')
    process.env.PATH = join(root, 'bin')
    const bundled = () => [embedded]
    expect(providerBinary('codex', bundled)).toBe(onPath)
    process.env.PATH = join(root, 'empty')
    expect(providerBinary('codex', bundled)).toBe(embedded)
  })
})
