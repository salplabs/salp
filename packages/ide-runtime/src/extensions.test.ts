import { describe, expect, it } from 'vite-plus/test'
import { EXTENSION_JSON_LIMIT } from './extensionJson'
import {
  scanExtensions,
  buildExtensionSnapshot,
  type ExtensionSource,
  scopedExtensionStore,
  type ExtensionSnapshot,
  type ExtensionFileStore
} from './extensions'

async function discoverExtensions(sources: ExtensionSource[]) {
  return buildExtensionSnapshot((await Promise.all(sources.map(scanExtensions))).flat())
}

function memoryStore(files: Record<string, string>): ExtensionFileStore {
  const values = new Map(Object.entries(files))
  return {
    async list(path = '') {
      const prefix = path ? `${path}/` : ''
      const names = new Map<string, 'file' | 'directory'>()
      for (const file of values.keys()) {
        if (!file.startsWith(prefix)) continue
        const rest = file.slice(prefix.length)
        const [name, ...tail] = rest.split('/')
        names.set(name!, tail.length ? 'directory' : 'file')
      }
      return [...names].map(([name, kind]) => ({
        name,
        path: path ? `${path}/${name}` : name,
        kind
      }))
    },
    async readText(path) {
      const value = values.get(path)
      if (value === undefined) throw new Error(`Missing ${path}`)
      return value
    },
    async remove(path) {
      for (const file of [...values.keys()]) {
        if (file === path || file.startsWith(`${path}/`)) values.delete(file)
      }
    }
  }
}

function manifest(id: string, name = id, themePath = 'themes/theme.json') {
  return JSON.stringify({
    id,
    name,
    version: '1.0.0',
    contributes: { themes: [{ id: 'theme', label: `${name} Theme`, path: themePath }] }
  })
}

const theme = JSON.stringify({
  schemaVersion: 1,
  mode: 'dark',
  ui: { background: '#111827', primary: { 500: '#8b5cf6' } },
  editor: {
    background: '#111827',
    foreground: '#f8fafc',
    selection: '#4c1d95',
    activeLine: '#1f2937',
    cursor: '#f8fafc',
    gutter: '#9ca3af',
    syntax: { comment: '#9ca3af', string: '#86efac' }
  }
})

describe('extension discovery', () => {
  it('loads valid themes and keeps ordering deterministic', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'zeta/manifest.json': manifest('zeta'),
          'zeta/themes/theme.json': theme,
          'alpha/manifest.json': manifest('alpha'),
          'alpha/themes/theme.json': theme
        })
      }
    ])

    expect(snapshot.effective.map(record => record.manifest?.id)).toEqual(['alpha', 'zeta'])
    expect(snapshot.themes.map(theme => theme.extensionId)).toEqual(['alpha', 'zeta'])
    expect(snapshot.records.every(record => record.errors.length === 0)).toBe(true)
  })

  it('reads themes, build hooks, and UI metadata from one package manifest', async () => {
    const source = JSON.parse(manifest('mixed'))
    source.contributes.loaders = [{ name: 'hello', path: 'loaders/hello.ts' }]
    source.contributes.ui = { path: 'extension.ts' }
    const snapshot = await discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({
          'mixed/manifest.json': JSON.stringify(source),
          'mixed/themes/theme.json': theme
        })
      }
    ])
    expect(snapshot.records[0]?.errors).toEqual([])
    expect(snapshot.themes[0]?.extensionId).toBe('mixed')
    expect(snapshot.effective[0]?.manifest?.contributes?.ui).toEqual({ path: 'extension.ts' })
    expect(snapshot.effective[0]?.manifest?.contributes?.loaders).toEqual([
      { name: 'hello', path: 'loaders/hello.ts' }
    ])
  })

  it('isolates a theme path that escapes its directory', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({
          'bad/manifest.json': manifest('bad', 'Bad', 'themes/../theme.json'),
          'good/manifest.json': manifest('good'),
          'good/themes/theme.json': theme
        })
      }
    ])
    expect(snapshot.records.find(record => record.directory === 'bad')?.errors[0]?.path).toBe(
      'bad/manifest.json.contributes.themes.0.path'
    )
    expect(snapshot.themes.map(item => item.extensionId)).toEqual(['good'])
  })

  it('reports null manifests and prevents null themes from displacing global packages', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'same/manifest.json': manifest('same'),
          'same/themes/theme.json': theme
        })
      },
      {
        scope: 'workspace',
        store: memoryStore({
          'empty/manifest.json': 'null',
          'same/manifest.json': manifest('same'),
          'same/themes/theme.json': 'null'
        })
      }
    ])
    expect(
      snapshot.records
        .filter(record => record.scope === 'workspace')
        .map(record => record.errors[0]?.message)
    ).toEqual(['Manifest must be a JSON object.', 'Theme must be a JSON object.'])
    expect(snapshot.effective.map(record => record.scope)).toEqual(['global'])
  })

  it('counts UTF-8 bytes for both manifests and themes', async () => {
    const text = 'é'.repeat(EXTENSION_JSON_LIMIT / 2)
    const snapshot = await discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({
          'big/manifest.json': JSON.stringify({
            ...JSON.parse(manifest('big')),
            description: text
          }),
          'big/themes/theme.json': theme,
          'demo/manifest.json': manifest('demo'),
          'demo/themes/theme.json': JSON.stringify({ ...JSON.parse(theme), description: text })
        })
      }
    ])
    expect(snapshot.records.map(record => record.errors[0]?.message)).toEqual(
      Array(2).fill(`JSON file exceeds the ${EXTENSION_JSON_LIMIT} byte limit.`)
    )
  })

  it('rejects an unterminated comment after a workspace manifest', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'same/manifest.json': manifest('same'),
          'same/themes/theme.json': theme
        })
      },
      {
        scope: 'workspace',
        store: memoryStore({
          'same/manifest.json': manifest('same') + ' /* unfinished',
          'same/themes/theme.json': theme
        })
      }
    ])
    expect(snapshot.effective.map(record => record.scope)).toEqual(['global'])
  })

  it('reads files that start with a byte order mark', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({
          'demo/manifest.json': '\uFEFF' + manifest('demo'),
          'demo/themes/theme.json': '\uFEFF' + theme
        })
      }
    ])
    expect(snapshot.records[0]?.errors).toEqual([])
    expect(snapshot.themes).toHaveLength(1)
  })

  it('reads manifest comments without changing string contents', async () => {
    const source = manifest('demo', 'A // B').replace('{', '{\n// note\n/* test */')
    const snapshot = await discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({ 'demo/manifest.json': source, 'demo/themes/theme.json': theme })
      }
    ])
    expect(snapshot.effective[0]?.manifest?.name).toBe('A // B')
  })

  it.each([
    { path: 'loaders/hello.ts', language: 'missing' },
    { path: '../hello.ts', language: 'known' }
  ])('does not let a valid loader field mask an invalid one in %j', async loader => {
    const source = JSON.parse(manifest('mixed'))
    source.contributes.loaders = [{ name: 'hello', ...loader }]
    source.contributes.languages = [{ id: 'known', extensions: ['.hello'], path: 'hello.json' }]
    const snapshot = await discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({
          'mixed/manifest.json': JSON.stringify(source),
          'mixed/themes/theme.json': theme
        })
      }
    ])
    expect(snapshot.records[0]?.errors[0]?.path).toBe('mixed/manifest.json.contributes.loaders.0')
  })

  function recordsById(snapshot: ExtensionSnapshot) {
    return Object.fromEntries(
      snapshot.records.map(record => [record.manifest?.id ?? record.directory, record])
    )
  }
  it('accepts chrome colors and rejects unknown chrome roles', async () => {
    const withChrome = (chrome: unknown) => JSON.stringify({ ...JSON.parse(theme), chrome })
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'glow/manifest.json': manifest('glow'),
          'glow/themes/theme.json': withChrome({
            glow: '#8b5cf633',
            glowFar: 'transparent',
            salp: '#8b5cf6'
          }),
          'bad/manifest.json': manifest('bad'),
          'bad/themes/theme.json': withChrome({ halo: '#fff' })
        })
      }
    ])
    const byId = recordsById(snapshot)
    expect(byId.glow?.errors).toEqual([])
    expect(byId.glow?.themes[0]?.document.chrome).toEqual({
      glow: '#8b5cf633',
      glowFar: 'transparent',
      salp: '#8b5cf6'
    })
    expect(
      byId.bad?.errors.some(error => error.message.includes("Unsupported chrome role 'halo'"))
    ).toBe(true)
  })

  it('accepts an editor link color and rejects an invalid one', async () => {
    const withLink = (link: unknown) => {
      const source = JSON.parse(theme)
      return JSON.stringify({ ...source, editor: { ...source.editor, link } })
    }
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'good/manifest.json': manifest('good'),
          'good/themes/theme.json': withLink('#38bdf8'),
          'bad/manifest.json': manifest('bad'),
          'bad/themes/theme.json': withLink('url(x)')
        })
      }
    ])
    const byId = recordsById(snapshot)
    expect(byId.good?.errors).toEqual([])
    expect(byId.good?.themes[0]?.document.editor.link).toBe('#38bdf8')
    expect(byId.bad?.errors.some(error => error.path?.endsWith('.editor.link'))).toBe(true)
  })

  it('accepts three bracket pair colors and rejects other lists', async () => {
    const withBrackets = (brackets: unknown) => {
      const source = JSON.parse(theme)
      return JSON.stringify({ ...source, editor: { ...source.editor, brackets } })
    }
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'good/manifest.json': manifest('good'),
          'good/themes/theme.json': withBrackets(['#fcd34d', 'oklch(0.7 0.2 320)', 'skyblue']),
          'short/manifest.json': manifest('short'),
          'short/themes/theme.json': withBrackets(['#fcd34d']),
          'bad/manifest.json': manifest('bad'),
          'bad/themes/theme.json': withBrackets(['#fcd34d', 'url(x)', '#7dd3fc'])
        })
      }
    ])
    const byId = recordsById(snapshot)
    expect(byId.good?.errors).toEqual([])
    expect(byId.good?.themes[0]?.document.editor.brackets).toHaveLength(3)
    expect(byId.short?.errors.some(error => error.path?.endsWith('.editor.brackets'))).toBe(true)
    expect(byId.bad?.errors.some(error => error.path?.endsWith('.editor.brackets.1'))).toBe(true)
  })

  it('lets a workspace extension override a global extension with the same id', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'same/manifest.json': manifest('same', 'Global'),
          'same/themes/theme.json': theme
        })
      },
      {
        scope: 'workspace',
        store: memoryStore({
          'same/manifest.json': manifest('same', 'Workspace'),
          'same/themes/theme.json': theme
        })
      }
    ])

    expect(snapshot.records).toHaveLength(2)
    expect(snapshot.effective).toHaveLength(1)
    expect(snapshot.effective[0]?.manifest?.name).toBe('Workspace')
    expect(snapshot.effective[0]?.scope).toBe('workspace')
  })

  it('isolates malformed manifests, unsafe paths, and invalid themes', async () => {
    const snapshot = await discoverExtensions([
      {
        scope: 'global',
        store: memoryStore({
          'bad/manifest.json': '{',
          'unsafe/manifest.json': manifest('unsafe', 'Unsafe', '../theme.json'),
          'invalid/manifest.json': manifest('invalid'),
          'invalid/themes/theme.json': JSON.stringify({ schemaVersion: 1, mode: 'blue' })
        })
      }
    ])

    expect(snapshot.effective).toHaveLength(0)
    expect(snapshot.records).toHaveLength(3)
    expect(snapshot.records.every(record => record.errors.length > 0)).toBe(true)
  })

  it('supports removing an extension directory through a scoped store', async () => {
    const backing = memoryStore({
      'salp/extensions/demo/manifest.json': manifest('demo'),
      'salp/extensions/demo/themes/theme.json': theme
    })
    const scoped = scopedExtensionStore(backing)
    expect(await scoped.list()).toEqual([{ name: 'demo', path: 'demo', kind: 'directory' }])
    expect(await scoped.readText('demo/manifest.json')).toBe(manifest('demo'))
    await scoped.remove('demo')
    await expect(backing.readText('salp/extensions/demo/manifest.json')).rejects.toThrow()
  })
})

it('accepts local lexers without a guest, validates data and keeps them out of loaders', async () => {
  const discover = async (lexer: unknown, loaders: unknown[] = []) =>
    discoverExtensions([
      {
        scope: 'workspace',
        store: memoryStore({
          'local/manifest.json': JSON.stringify({
            name: 'Local',
            id: 'local',
            version: '1',
            contributes: { languages: [{ id: 'shader', extensions: ['.glsl'], lexer }], loaders }
          })
        })
      }
    ])
  expect((await discover({ keywords: 'uniform' })).effective).toHaveLength(1)
  expect((await discover({ triggers: {} })).records[0]?.errors[0]?.path).toMatch(
    /languages.0.lexer/
  )
  expect((await discover({}, [{ name: 'read', language: 'shader' }])).effective).toHaveLength(0)
})
