import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vite-plus/test'
import { resolveServerCommand } from './serverPath'

function withTempDir(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'salp-vscode-'))
  try {
    run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('an explicit server path wins', () =>
  withTempDir(root => {
    const configured = resolveServerCommand(root, '/custom/salp', [])
    assert.equal(configured.source, 'configured')
    assert.equal(configured.command, '/custom/salp')
  }))

test('the configured path expands the workspace folder literally', () =>
  withTempDir(root => {
    const workspace = join(root, 'project $&')
    const resolved = resolveServerCommand(root, '${workspaceFolder}/target/debug/salp', [workspace])
    assert.equal(resolved.source, 'configured')
    assert.equal(resolved.command, workspace + '/target/debug/salp')
  }))

test('released extensions ignore workspace builds', () =>
  withTempDir(root => {
    const debugDir = join(root, 'target', 'debug')
    mkdirSync(debugDir, { recursive: true })
    writeFileSync(join(debugDir, 'salp'), '')
    const resolved = resolveServerCommand(join(root, 'extension'), 'salp', [root], 'linux', false)
    assert.equal(resolved.source, 'path')
  }))

test('the bundled CLI comes before PATH', () =>
  withTempDir(root => {
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const binary = join(binDir, process.platform === 'win32' ? 'salp.exe' : 'salp')
    writeFileSync(binary, '')
    const resolved = resolveServerCommand(root, 'salp', [])
    assert.equal(resolved.source, 'bundled')
    assert.equal(resolved.command, binary)
  }))

test('development finds a workspace build', () =>
  withTempDir(root => {
    const workspace = join(root, 'project')
    const debugDir = join(workspace, 'target', 'debug')
    mkdirSync(debugDir, { recursive: true })
    const binary = join(debugDir, process.platform === 'win32' ? 'salp.exe' : 'salp')
    writeFileSync(binary, '')
    const resolved = resolveServerCommand(join(root, 'extension'), 'salp', [workspace])
    assert.equal(resolved.source, 'workspace')
    assert.equal(resolved.command, binary)
  }))
