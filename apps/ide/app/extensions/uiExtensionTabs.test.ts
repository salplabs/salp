import { expect, it, vi } from 'vitest'
import { createUiExtensionHost, useTabs } from '@salplabs/ide-extension-api'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { TabHost } from '~/workbench/editor/tabHost'
import { isReloadableTab } from '~/workbench/editor/tabs'
import { createEditorDefinitionRegistry } from '../../test/editorRegistry'
import { createExtensionTabs, extensionSessionDefinition } from './uiExtensionTabs'

it('reuses a file view per contribution and closes only the owning extension’s tabs', async () => {
  const path = 'BP/entities/beetle.json'
  const tabHost = new TabHost({
    registry: createEditorDefinitionRegistry([extensionSessionDefinition])
  })
  const documents = useIdeWorkspace([], { tabHost })
  const runtime = createUiExtensionHost()
  const unbind = runtime.bind({
    showSidebar: () => false,
    tabs: createExtensionTabs(documents, () => true)
  })
  function install(id: string, reloadable = false) {
    let tabs!: ReturnType<typeof useTabs>
    runtime.install(
      { id, name: id, version: '1.0.0', contributes: { ui: { path: 'index.tsx' } } },
      () => {
        tabs = useTabs()
        tabs.register({
          id: 'details',
          title: 'Details',
          icon: 'file',
          reloadable,
          render: () => null
        })
      }
    )
    return async () => {
      await runtime.enable(id)
      return () => tabs.open('details', path)
    }
  }
  const first = await install('first', true)()
  const second = await install('second')()
  expect(first()).toBe(true)
  const initialTab = documents.groupStore.getActiveTab()!
  const initial = initialTab.id
  const onReloadPreview = vi.fn()
  const localActions = extensionSessionDefinition.actionAdapter
    .createGroups({ session: tabHost.acquire(initialTab), onReloadPreview }, null)
    .flatMap(group => group.actions)
  expect(localActions.map(action => action.title)).toEqual(['Reload'])
  expect(isReloadableTab(initialTab)).toBe(true)
  await localActions[0]?.run?.()
  expect(onReloadPreview).toHaveBeenCalledOnce()
  expect(first()).toBe(true)
  expect(documents.groupStore.getActiveTab()?.id).toBe(initial)
  expect(second()).toBe(true)
  expect(documents.groupStore.listTabs()).toHaveLength(2)
  expect(
    extensionSessionDefinition.actionAdapter.createGroups(
      {
        session: tabHost.acquire(documents.groupStore.getActiveTab()!)
      },
      null
    )
  ).toEqual([])
  expect(documents.groupStore.referencesPath(path)).toBe(false)

  runtime.disable('first')
  expect(first()).toBe(false)
  expect(documents.groupStore.listTabs()).toHaveLength(1)
  expect(documents.groupStore.getTab(initial!)).toBeUndefined()
  unbind()
  expect(documents.groupStore.listTabs()).toHaveLength(0)
  runtime.dispose()
  await tabHost.clear()
})
