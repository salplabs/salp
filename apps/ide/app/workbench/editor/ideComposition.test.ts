import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TabHost } from './tabHost'
import { createReadonlyResource } from '../resources/editorResources'
import {
  configureIdeFeatureEditors,
  ideActionMetadata,
  ideContributions,
  listIdeFileOpeners,
  installIdeComposition
} from './ideComposition'
import { flattenActionGroups } from '~/utils/actions'

describe('IDE composition', () => {
  beforeEach(async () => {
    const { createIdeComposition } = await import('../../../solid/features/ideFeatures')
    installIdeComposition(createIdeComposition)
    await Promise.all(
      ideContributions()
        .listFeatureIds()
        .map(id => ideContributions().loadFeature(id))
    )
  })

  it('supplies the same catalog directly to every host', async () => {
    const first = { configureRegistry: vi.fn(), clear: vi.fn(async () => {}) }
    const second = { configureRegistry: vi.fn(), clear: vi.fn(async () => {}) }
    configureIdeFeatureEditors(first)
    configureIdeFeatureEditors(second)
    expect(first.configureRegistry).toHaveBeenCalledWith(ideContributions())
    expect(second.configureRegistry).toHaveBeenCalledWith(ideContributions())
    expect(
      ideContributions()
        .list()
        .map(editor => editor.type)
    ).toEqual(expect.arrayContaining(['flow', 'world', 'structure']))
    const { ideFeatureDescriptors } = await import('../../../solid/features/ideFeatures')
    expect(
      ideContributions()
        .listFeatures()
        .map(feature => feature.id)
    ).toEqual(ideFeatureDescriptors.map(feature => feature.id))
  })

  it('waits for project closure once and reuses shared native registrations in the next project', async () => {
    const catalog = ideContributions()
    const adapter = catalog.paneRegistrations.adapter('image')
    const renderer = catalog.paneRegistrations.renderer('texture')
    expect(adapter).toBeDefined()
    expect(renderer).toBeDefined()
    const host = new TabHost()
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const closeResource = vi.fn(() => gate)
    host.retainDocumentResource('background', 'background', () => ({
      ...createReadonlyResource({ identity: 'background', loader: async () => 'source' }),
      close: closeResource
    }))
    const registration = configureIdeFeatureEditors(host)
    const closing = registration.close()
    expect(registration.close()).toBe(closing)
    await vi.waitFor(() => expect(closeResource).toHaveBeenCalledOnce())
    expect(host.resources.list()).toHaveLength(1)
    finish()
    await closing
    expect(host.resources.list()).toHaveLength(0)
    expect(ideContributions().get('flow').type).toBe('flow')
    expect(catalog.paneRegistrations.adapter('image')).toBe(adapter)
    expect(catalog.paneRegistrations.renderer('texture')).toBe(renderer)

    const nextProject = new TabHost()
    const nextRegistration = configureIdeFeatureEditors(nextProject)
    expect(nextProject.definitionRegistry).toBe(catalog)
    await nextProject.definitionRegistry!.ensure?.('image')
    expect(catalog.paneRegistrations.adapter('image')).toBe(adapter)
    expect(catalog.paneRegistrations.renderer('texture')).toBe(renderer)
    await nextRegistration.close()
    expect(catalog.paneRegistrations.adapter('image')).toBe(adapter)
    expect(catalog.paneRegistrations.renderer('texture')).toBe(renderer)
  })

  it('reports failed host closure without retiring another host catalog', async () => {
    const failure = new Error('close failed')
    const first = {
      configureRegistry: vi.fn(),
      clear: vi.fn(async () => {
        throw failure
      })
    }
    const second = { configureRegistry: vi.fn(), clear: vi.fn(async () => {}) }
    const registration = configureIdeFeatureEditors(first)
    configureIdeFeatureEditors(second)
    const closing = registration.close()
    await expect(closing).rejects.toBe(failure)
    expect(registration.close()).toBe(closing)
    expect(first.clear).toHaveBeenCalledOnce()
    expect(ideContributions().get('file').type).toBe('file')
  })

  it('reads inactive feature commands without constructing editor sessions', () => {
    const actions = flattenActionGroups(ideActionMetadata())
    expect(actions.find(action => action.id === 'flow.search')?.category).toBe('Flow')
    expect(actions.find(action => action.id === 'texture.panel.frames')?.keybindId).toBe(
      'editor.panel.frames'
    )
    expect(listIdeFileOpeners().map(opener => opener.id)).toContain('dialogue')
  })
})
