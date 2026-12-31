import { readFileSync } from 'node:fs'
import { expect, it } from 'vite-plus/test'

it('keeps workspace ownership independent of Vue and runtime implementations', () => {
  for (const name of ['workspaceController', 'workspaceResourceRegistry', 'workspaceSources']) {
    const source = readFileSync(new URL(`./${name}.ts`, import.meta.url), 'utf8')
    expect(source).not.toMatch(/(?:from\s+|import\s*(?:\(\s*)?)['"](?:vue|@vue\/[^'"]+)['"]/)
    expect(source).not.toContain('@tauri-apps/')
    expect(source).not.toContain('@salplabs/salp-wasm')
    expect(source).not.toContain('@salplabs/ide-runtime')
  }
})
