import { describe, expect, it } from 'vitest'
import type { ScaffoldCatalog } from '@salplabs/ide-runtime/protocol'
import { testScaffoldCatalog } from '../../../test/scaffoldCatalog'
import {
  availableStarterFiles,
  isPng,
  namespaceError,
  newProjectValues,
  projectNameError,
  projectNamespace,
  projectScaffold,
  readNewProjectPreferences,
  takenProjectNames,
  withCatalogDefaults
} from './newProject'

const catalog: ScaffoldCatalog = {
  ...testScaffoldCatalog,
  experimentalGameplay: [
    { id: 'beta', label: 'Beta APIs', description: 'Scripting betas', icon: 'i-lucide-flask' }
  ],
  individualFiles: [
    {
      id: 'itemTexture',
      label: 'Item textures',
      packType: 'resourcePack',
      path: 'textures/item_texture.json',
      experimentalGameplay: []
    },
    {
      id: 'betaScript',
      label: 'Beta script',
      packType: 'behaviorPack',
      path: 'scripts/main.js',
      experimentalGameplay: ['beta']
    }
  ]
} as ScaffoldCatalog

describe('new project', () => {
  it('scaffolds an add-on with a derived namespace and current stable version', () => {
    const values = { ...newProjectValues(catalog, 'Me'), name: 'Ruby Tools!' }
    expect(projectScaffold(catalog, values)).toMatchObject({
      name: 'Ruby Tools!',
      packTypes: ['behaviorPack', 'resourcePack'],
      behaviorPackDependsOnResourcePack: true,
      namespace: 'ruby_tools',
      author: 'Me',
      targetVersion: '1.21.50',
      experimentalGameplay: { beta: false },
      individualFiles: []
    })
  })

  it('never sends an empty target version', () => {
    const draft = { ...newProjectValues(null), name: 'Early' }
    expect(draft.targetVersion).toBe('')
    expect(projectScaffold({ ...catalog, targetVersions: [], currentStable: '' }, draft)).toBeNull()
    expect(projectScaffold(catalog, draft)?.targetVersion).toBe('1.21.50')
  })

  it('fills a draft made before the catalog loaded, keeping the edits', () => {
    const draft = { ...newProjectValues(null, 'Me'), name: 'Early bird' }
    expect(draft.type).toBe('')
    const filled = withCatalogDefaults(draft, catalog)
    expect(filled).toMatchObject({
      name: 'Early bird',
      author: 'Me',
      type: 'addon',
      targetVersion: '1.21.50'
    })
    const chosen = { ...filled, type: 'behavior', targetVersion: '1.22.0' }
    expect(withCatalogDefaults(chosen, catalog)).toBe(chosen)
  })

  it('offers starter files only for the chosen packs and experiments', () => {
    const resources = {
      ...newProjectValues(catalog),
      type: 'resources',
      files: ['itemTexture', 'betaScript']
    }
    expect(availableStarterFiles(catalog, resources).map(file => file.id)).toEqual(['itemTexture'])
    expect(projectScaffold(catalog, resources)).toMatchObject({
      packTypes: ['resourcePack'],
      individualFiles: [{ id: 'itemTexture', values: {} }]
    })
    const beta = {
      ...newProjectValues(catalog),
      type: 'behavior',
      experiments: ['beta'],
      files: ['betaScript']
    }
    expect(projectScaffold(catalog, beta)?.individualFiles).toEqual([
      { id: 'betaScript', values: {} }
    ])
  })

  it('accepts only folder names every desktop can store', () => {
    expect(projectNameError('', [])).toBe('Enter a project name.')
    expect(projectNameError('a/b', [])).toContain('one folder name')
    expect(projectNameError('a:b', [])).toContain('one folder name')
    expect(projectNameError('pack.', [])).toContain('end with a dot')
    expect(projectNameError('CON', [])).toContain('reserved by Windows')
    expect(projectNameError('lpt1.txt', [])).toContain('reserved by Windows')
    expect(projectNameError('Console', [])).toBeNull()
    // Mirrors the Rust scaffold rule: trailing spaces before the dot, C1 controls.
    expect(projectNameError('CON .txt', [])).toContain('reserved by Windows')
    expect(projectNameError('a\u0085b', [])).toContain('one folder name')
    for (const name of ['éé', 'a€', 'COM0', 'ééé']) expect(projectNameError(name, [])).toBeNull()
    expect(projectNameError('  Padded  ', [])).toBeNull()
  })

  it('checks a taken name case-insensitively, only where the project goes', () => {
    const projects = [
      { name: 'Ruby', origin: 'opfs' as const },
      { name: 'Linked', origin: 'fsa-library' as const, libraryId: 'studio' }
    ]
    const workspace = takenProjectNames(projects, { value: 'opfs' })
    expect(workspace).toEqual(['Ruby'])
    expect(projectNameError('ruby', workspace)).toContain('already exists')
    expect(projectNameError('linked', workspace)).toBeNull()
    const studio = takenProjectNames(projects, { value: 'library', libraryId: 'studio' })
    expect(projectNameError('LINKED', studio)).toContain('already exists')
    expect(projectNameError('Ruby', studio)).toBeNull()
    expect(takenProjectNames(projects, { value: 'native' })).toEqual([])
  })

  it('derives namespaces like the scaffold and refuses reserved ones', () => {
    const reserved = catalog.reservedNamespaces
    expect(projectNamespace('2 Crème Brûlée')).toBe('addon_2_creme_brulee')
    expect(projectNamespace('!!!')).toBe('addon')
    // Same vectors as `sanitize_namespace` in crates/project/src/scaffold.rs.
    expect(projectNamespace('Über Pack')).toBe('uber_pack')
    expect(projectNamespace('Café Crème')).toBe('cafe_creme')
    expect(projectNamespace('ﬁre ①')).toBe('fire_1')
    expect(projectNamespace('日本')).toBe('addon')
    expect(projectNamespace('  ')).toBe('')
    expect(projectNamespace('Minecraft')).toBe('minecraft')
    expect(namespaceError('minecraft', reserved)).toContain('reserved')
    expect(namespaceError('9lives', reserved)).toContain('starting with a letter')
    expect(namespaceError('my_addon', reserved)).toBeNull()
    expect(namespaceError('', reserved)).toBeNull()
  })

  it('reads only well-formed saved preferences', () => {
    const storage = (value: string) => ({ getItem: () => value })
    expect(readNewProjectPreferences(storage('not json'))).toEqual({})
    expect(readNewProjectPreferences(storage('[1]'))).toEqual({})
    expect(
      readNewProjectPreferences(storage('{"author":7,"destination":"cloud","libraryId":"x"}'))
    ).toEqual({})
    expect(
      readNewProjectPreferences(
        storage('{"author":"Me","destination":"library","libraryId":"studio"}')
      )
    ).toEqual({ author: 'Me', destination: 'library', libraryId: 'studio' })
    expect(
      readNewProjectPreferences(storage('{"destination":"opfs","libraryId":"stale"}'))
    ).toEqual({ destination: 'opfs' })
  })

  it('recognises PNG icons', () => {
    expect(isPng(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]))).toBe(true)
    expect(isPng(new TextEncoder().encode('GIF89a'))).toBe(false)
  })
})

it('opens with default preferences when the storage getter is denied', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException('Storage denied', 'SecurityError')
    }
  })
  try {
    expect(readNewProjectPreferences()).toEqual({})
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})
