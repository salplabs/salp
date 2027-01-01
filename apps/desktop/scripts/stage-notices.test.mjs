import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vite-plus/test'

test('desktop staging returns the inventory it wrote and preserves it when inputs are missing', async () => {
  using checkout = mkdtempDisposableSync(join(tmpdir(), 'salp-notices-'))
  const root = checkout.path
  const sidecar = join(root, 'target/agent-host/notices.json')
  mkdirSync(join(root, 'target/agent-host'), { recursive: true })
  mkdirSync(join(root, 'share/doc/rust'), { recursive: true })
  writeFileSync(join(root, 'share/doc/rust/COPYRIGHT-library.html'), '<p>Rust notices</p>')
  writeFileSync(join(root, 'Cargo.lock'), 'fixture')
  writeFileSync(
    sidecar,
    JSON.stringify({ version: 1, binaries: [], notices: [{ id: 'agent', text: 'Host terms' }] })
  )
  vi.doMock('../../../.github/scripts/commands.mjs', () => ({ ROOT: root }))
  vi.doMock('node:child_process', () => ({
    execFileSync(command, args) {
      if (command === 'rustc') return args[0] === '-vV' ? 'rustc 1.99.0\nhost: test-host' : root
      const packages = ['salp_desktop', 'salp_wasm'].map(name => ({
        id: name,
        name,
        version: '1',
        manifest_path: join(root, 'Cargo.toml')
      }))
      return JSON.stringify({ packages, resolve: { nodes: [] } })
    }
  }))
  const { prepareNativeNotices } = await import('./native-notices.mjs')
  const { file, count, target } = prepareNativeNotices()
  const staged = readFileSync(file, 'utf8')
  const inventory = JSON.parse(staged)
  expect(inventory.target).toBe(target)
  expect(inventory.notices).toHaveLength(count)
  expect(inventory.notices.map(item => item.text)).toEqual(
    expect.arrayContaining([
      'Host terms',
      'Rust notices',
      expect.stringContaining(
        '\n\nrust-standard-library@1.99.0: https://github.com/rust-lang/rust/tree/1.99.0/library'
      )
    ])
  )
  writeFileSync(sidecar, '{}')
  expect(prepareNativeNotices).toThrow('Agent host notices are incomplete')
  expect(readFileSync(file, 'utf8')).toBe(staged)
})
