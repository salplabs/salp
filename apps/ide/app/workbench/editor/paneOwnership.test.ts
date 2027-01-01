import { readTextDocument } from '~/workbench/editor/sourceText'
import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createEffect, createMemo, createSignal, flush, untrack } from '@solidjs/signals'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkbenchPane } from '../../../solid/runtime/editor/pane'
import { ideContributions } from './ideCompositionStore'
import { useTextPane } from '../../../solid/runtime/editor/useTextPane'
import type { EditorPaneBinding } from '~/workbench/editor/paneInput'
import { createDocumentResource, type DocumentResource } from '../resources/editorResources'
import type { EditorDefinition, EditorSessionFactoryContext } from './editorDefinitions'
import type { EditorPaneActionBridge, EditorPaneHandle, EditorPaneServices } from './editorRegistry'
import { createFileTab, type IdeFileTab } from './ideTabs'
import { EditorResourceRegistry } from '../resources/editorResourceStore'
import { TabHost } from './tabHost'
import { useTabSession } from './useTabSession'

/** Where the user is. An opening may only take the focus if this is still the same. */
const user = vi.hoisted(() => ({ place: 'tab' }))
vi.mock('~/workbench/editor/openingFocus', () => ({
  claimFocus() {
    const { place } = user
    return () => user.place === place
  }
}))

const owners: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  for (const owner of owners.splice(0).reverse()) owner.dispose()
  ideContributions().paneRegistrations.registerAdapter('file', useTextPane)
})

function createDefinition(onPersist?: () => void, exposePanels = false): EditorDefinition {
  return {
    type: 'file',
    createViewState: () => ({}),
    actionAdapter: { getState: () => ({}), writeState: () => undefined, createGroups: () => [] },
    createSession: ({ tab, resources }: EditorSessionFactoryContext) => {
      const identity = `probe:${tab.path}`
      return {
        resources: [
          resources.acquire(identity, () =>
            createDocumentResource({
              identity,
              initialSource: `source:${tab.path}`,
              readValue: readTextDocument
            })
          )
        ]
      }
    },
    getProps: context => ({
      source: (context.session.resources[0] as DocumentResource<string>).source.value,
      persist: onPersist,
      panels: exposePanels
    })
  }
}
const services: EditorPaneServices = { readonly: false, fontSize: 13, tabSize: 4, onCursor() {} }
const actions: EditorPaneActionBridge = { state: {}, emit() {} }
function createHost(definition = createDefinition(), resources = new EditorResourceRegistry()) {
  return new TabHost({ resources, registry: { get: () => definition, list: () => [definition] } })
}

/** Observe the canonical props and expose a native pane's handle. */
async function mountPane(
  tabHost: TabHost,
  tab: IdeFileTab,
  actionBridge = actions,
  positionHandle?: () => EditorPaneHandle | null
) {
  let source: (() => unknown) | undefined
  ideContributions().paneRegistrations.registerAdapter('file', incoming => {
    return {
      pane: createMemo(() => {
        const props = incoming.props()
        return {
          type: 'feature' as const,
          renderer: 'probe',
          connectionId: Symbol('probe'),
          key: incoming.key(),
          model: props
        }
      }),
      handle: createMemo<EditorPaneHandle | null>(() => {
        if (positionHandle) return positionHandle()
        const props = incoming.props()
        return {
          persistTransientState: () => (props.persist as (() => void) | undefined)?.(),
          panels: props.panels
            ? {
                toggle() {},
                snapshot: () => ({ sizes: {}, collapsed: {}, open: {}, activeMobileTab: null }),
                hasPanel: () => true
              }
            : undefined
        }
      })
    }
  })
  const owner = createLifetime()
  owners.push(owner)
  let acceptedTab = tab
  const [readTab, publishTab] = createSignal(tab)
  const [focused, setFocused] = createSignal(true)
  const props = {
    get tab() {
      return readTab()
    },
    isCurrentTab: (tab: import('~/workbench/editor/ideTabs').IdeTab) => acceptedTab === tab,
    get focused() {
      return focused()
    },
    services,
    actions: actionBridge,
    tabHost,
    binding: {
      showPane(pane: import('~/workbench/editor/editorPane').EditorPane | null) {
        source =
          pane?.type === 'feature'
            ? () => untrack(() => (pane.model as Record<string, unknown>).source)
            : undefined
      },
      elements: () => null
    } as unknown as EditorPaneBinding
  }
  const handle = owner.run(() => createWorkbenchPane(props))!
  await whenSettled()
  return {
    handle,
    source: () => source?.(),
    async setTab(next: IdeFileTab) {
      acceptedTab = next
      publishTab(next)
      await whenSettled()
    },
    async setFocused(value: boolean) {
      setFocused(value)
      await whenSettled()
    },
    unmount: () => owner.dispose()
  }
}

describe('native pane resource ownership', () => {
  it('saves the state of a pane once when it closes, and never when the focus moves', async () => {
    const persist = vi.fn()
    const tab = createFileTab({ id: 'pane', path: 'one.json', documentId: 'one', preview: false })
    const handle: EditorPaneHandle = { persistTransientState: persist }
    const pane = await mountPane(createHost(), tab, actions, () => handle)
    await pane.setFocused(false)
    await pane.setFocused(true)
    expect(persist).not.toHaveBeenCalled()
    pane.unmount()
    expect(persist).toHaveBeenCalledOnce()
  })

  it('saves the state of a hidden pane, but lets it open nothing', () => {
    const tab = createFileTab({ id: 'pane', path: 'one.json', documentId: 'one', preview: false })
    const tabHost = createHost()
    const emit = vi.fn<EditorPaneActionBridge['emit']>()
    const [isShown, show] = createSignal(true)
    let send: EditorPaneActionBridge['emit'] | undefined
    ideContributions().paneRegistrations.registerAdapter('file', incoming => {
      const context = createMemo(() => incoming.context())
      createEffect(context, current => {
        send = current?.actions.emit
      })
      return { pane: () => null, handle: () => null }
    })
    const owner = createLifetime()
    owners.push(owner)
    owner.run(() =>
      createWorkbenchPane({
        tab,
        focused: true,
        services,
        actions: { ...actions, emit },
        tabHost,
        isCurrentTab: () => true,
        isShown,
        binding: { showPane() {}, elements: () => null } as unknown as EditorPaneBinding
      })
    )
    flush()
    const types = () => emit.mock.calls.splice(0).map(([event]) => event.type)
    const sendAll = () => {
      send!({ type: 'state-change', state: {} })
      send!({ type: 'open-path', path: 'two.json' })
      send!({ type: 'open-source', path: 'one.json' })
      send!({ type: 'open-with', openerId: 'text', path: 'two.json' })
    }
    sendAll()
    expect(types()).toEqual(['state-change', 'open-path', 'open-source', 'open-with'])
    show(false)
    flush()
    sendAll()
    expect(types()).toEqual(['state-change'])
  })

  it('keeps the canonical resource across remounts and reflects sibling edits', async () => {
    const resources = new EditorResourceRegistry()
    const host = createHost(createDefinition(), resources)
    const tab = createFileTab({ id: 'pane', path: 'one.json', documentId: 'one', preview: false })
    const first = await mountPane(host, tab)
    const resource = resources.list()[0] as DocumentResource<string>
    expect(first.source()).toBe('source:one.json')
    await resource.commit('edited by sibling', { allowInvalid: true })
    await whenSettled()
    expect(first.source()).toBe('edited by sibling')
    first.unmount()
    const remounted = await mountPane(host, tab)
    await whenSettled()
    expect(remounted.source()).toBe('edited by sibling')
    expect(resources.list()[0]).toBe(resource)
    remounted.unmount()
    await host.clear()
  })

  it('keeps shared source subscriptions and history live after the first pane closes', async () => {
    const resources = new EditorResourceRegistry()
    const host = createHost(createDefinition(), resources)
    const tab = createFileTab({
      id: 'original-view',
      path: 'shared.json',
      documentId: 'shared',
      preview: false
    })
    const first = await mountPane(host, tab)
    const sibling = await mountPane(host, { ...tab, id: 'sibling-view' })
    const resource = resources.list()[0] as DocumentResource<string>
    const history = resource.history
    first.unmount()
    await resource.commit('edited after first pane closed', { allowInvalid: true })
    await whenSettled()
    expect(sibling.source()).toBe('edited after first pane closed')
    const reopened = await mountPane(host, tab)
    expect(resources.list()[0]).toBe(resource)
    expect(resource.history).toBe(history)
    await resource.commit('edited from reopened view', { allowInvalid: true })
    await whenSettled()
    expect(reopened.source()).toBe('edited from reopened view')
    expect(sibling.source()).toBe('edited from reopened view')
    await resource.undo()
    await whenSettled()
    expect(reopened.source()).toBe('edited after first pane closed')
    expect(sibling.source()).toBe('edited after first pane closed')
    reopened.unmount()
    sibling.unmount()
    await host.clear()
    expect(resources.list()).toEqual([])
  })

  it('retires the old resource and binds the new path', async () => {
    const resources = new EditorResourceRegistry()
    const host = createHost(createDefinition(), resources)
    const tab = createFileTab({
      id: 'path-switch',
      path: 'one.json',
      documentId: 'shared',
      preview: false
    })
    const pane = await mountPane(host, tab)
    const first = resources.list()[0] as DocumentResource<string>
    await pane.setTab({ ...tab, path: 'two.json' })
    expect(pane.source()).toBe('source:two.json')
    expect(resources.list()).toHaveLength(1)
    expect(resources.list()[0]).not.toBe(first)
    expect(await first.commit('stale', { allowInvalid: true })).toBe(false)
    pane.unmount()
    await host.clear()
  })

  it('goes from one open tab to the next without a pane that loads', async () => {
    const host = createHost()
    const tabs = ['one', 'two'].map(name =>
      createFileTab({ id: name, path: `${name}.json`, documentId: name, preview: false })
    )
    const owner = createLifetime()
    owners.push(owner)
    const [tab, setTab] = createSignal(tabs[0]!)
    for (const tab of tabs) host.acquire(tab)
    const seen: unknown[] = []
    owner.run(() => {
      const { session, loading } = useTabSession(tab, host)
      createEffect(
        () => [session()?.tab.id, loading()],
        state => void seen.push(state)
      )
    })
    await whenSettled()
    seen.length = 0
    setTab(tabs[1]!)
    await whenSettled()
    expect(seen).toEqual([['two', false]])
    await host.clear()
  })

  it('offers a retry when its tab changed while the editor loaded', async () => {
    const host = createHost()
    vi.spyOn(host, 'hasDefinition').mockReturnValue(false)
    vi.spyOn(host, 'prepare').mockResolvedValueOnce(() => false)
    const owner = createLifetime()
    owners.push(owner)
    const tab = createFileTab({ id: 'late', path: 'a.json', documentId: 'a', preview: false })
    const pane = owner.run(() => useTabSession(() => tab, host))!
    await vi.waitFor(() => expect(pane.error()).toBe('Editor tab closed while loading.'))
    expect(pane.loading()).toBe(false)
    vi.spyOn(host, 'prepare').mockResolvedValueOnce(() => true)
    pane.retry()
    await vi.waitFor(() => expect(pane.session()?.tab.id).toBe('late'))
    expect([pane.loading(), pane.error()]).toEqual([false, null])
    await host.clear()
  })

  it('persists transient native state when the active tab changes', async () => {
    const persist = vi.fn()
    const host = createHost(createDefinition(persist))
    const tab = createFileTab({
      id: 'transient',
      path: 'one.json',
      documentId: 'one',
      preview: false
    })
    const pane = await mountPane(host, tab)
    await pane.setTab({ ...tab, path: 'two.json' })
    expect(persist).toHaveBeenCalled()
    pane.unmount()
    await host.clear()
  })

  it('forwards the native panel controller through the pane handle', async () => {
    const host = createHost(createDefinition(undefined, true))
    const tab = createFileTab({ id: 'panels', path: 'one.json', documentId: 'one', preview: false })
    const pane = await mountPane(host, tab)
    await whenSettled()
    expect(pane.handle.panels?.hasPanel?.('inspector')).toBe(true)
    pane.unmount()
    await host.clear()
  })

  it.each([true, false])(
    'reloads only the requested session when it attaches (replaced: %s)',
    async replaced => {
      const host = createHost()
      const tab = createFileTab({ id: 'preview', path: 'one.txt', documentId: 'one' })
      const [handle, attach] = createSignal<EditorPaneHandle | null>(null)
      const reload = vi.fn()
      const pane = await mountPane(host, tab, actions, handle)
      try {
        pane.handle.reload?.()
        if (replaced) await pane.setTab({ ...tab, path: 'two.txt', documentId: 'two' })
        attach({ reload })
        await whenSettled()
        await pane.setFocused(false)
        expect(reload).toHaveBeenCalledTimes(replaced ? 0 : 1)
      } finally {
        pane.unmount()
        await host.clear()
      }
    }
  )

  it('reveals the requested position when the text editor first attaches', async () => {
    const host = createHost()
    const tab = createFileTab({ id: 'diagnostic', path: 'problem.txt', documentId: 'problem' })
    const [handle, attach] = createSignal<EditorPaneHandle | null>(null)
    const revealPosition = vi.fn()
    const pane = await mountPane(host, tab, actions, handle)
    try {
      pane.handle.revealPosition?.(7, 3)
      expect(revealPosition).not.toHaveBeenCalled()
      attach({ revealPosition })
      await whenSettled()
      expect(revealPosition).toHaveBeenCalledExactlyOnceWith(7, 3)
    } finally {
      pane.unmount()
      await host.clear()
    }
  })

  it.each(['tab changed', 'request expired'])(
    'drops a pending reveal when the %s',
    async reason => {
      const host = createHost()
      const tab = createFileTab({ id: 'diagnostic', path: 'problem.txt', documentId: 'problem' })
      const [handle, attach] = createSignal<EditorPaneHandle | null>(null)
      const revealPosition = vi.fn()
      const pane = await mountPane(host, tab, actions, handle)
      let current = true
      try {
        pane.handle.revealPosition?.(7, 3, () => current)
        if (reason === 'tab changed') await pane.setTab({ ...tab, path: 'replacement.txt' })
        else current = false
        attach({ revealPosition })
        await whenSettled()
        expect(revealPosition).not.toHaveBeenCalled()
      } finally {
        pane.unmount()
        await host.clear()
      }
    }
  )

  it.each([false, true])(
    'focuses a late editor only if its tab stayed active: left and returned %s',
    async left => {
      const host = createHost()
      const tab = createFileTab({ id: 'late', path: 'one.txt', documentId: 'one' })
      const [handle, attach] = createSignal<EditorPaneHandle | null>(null)
      const focusEditor = vi.fn()
      const pane = await mountPane(host, tab, actions, handle)
      try {
        pane.handle.focusEditor?.()
        if (left) {
          await pane.setTab({ ...tab, path: 'two.txt' })
          await pane.setTab(tab)
        }
        attach({ focusEditor })
        await whenSettled()
        expect(focusEditor).toHaveBeenCalledTimes(left ? 0 : 1)
      } finally {
        pane.unmount()
        await host.clear()
      }
    }
  )

  it('leaves the focus where the user went while the editor loaded', async () => {
    const host = createHost()
    const tab = createFileTab({ id: 'late', path: 'one.txt', documentId: 'one' })
    const [handle, attach] = createSignal<EditorPaneHandle | null>(null)
    const focusEditor = vi.fn()
    const pane = await mountPane(host, tab, actions, handle)
    try {
      pane.handle.focusEditor?.()
      user.place = 'palette'
      attach({ focusEditor })
      await whenSettled()
      expect(focusEditor).not.toHaveBeenCalled()
      // That was only about this opening. Choosing the tab again takes the focus.
      pane.handle.focusEditor?.()
      expect(focusEditor).toHaveBeenCalledOnce()
    } finally {
      pane.unmount()
      await host.clear()
    }
  })

  it('rejects captured actions after same-id replacement and activation disposal', async () => {
    const captured: Array<EditorPaneActionBridge['emit']> = []
    const definition = createDefinition()
    const getProps = definition.getProps
    definition.getProps = context => {
      captured.push(context.actions.emit)
      return getProps(context)
    }
    const host = createHost(definition)
    const tab = createFileTab({ id: 'same-id', path: 'one.json', documentId: 'one' })
    const emit = vi.fn()
    const pane = await mountPane(host, tab, { ...actions, emit })
    await whenSettled()
    const oldEmit = captured.at(-1)!
    await pane.setTab({ ...tab, path: 'two.json' })
    const currentEmit = captured.at(-1)!
    const event = { type: 'open-with' as const, openerId: 'probe', path: 'owned.bin' }
    oldEmit(event)
    expect(emit).not.toHaveBeenCalled()
    currentEmit(event)
    expect(emit).toHaveBeenCalledExactlyOnceWith(event, tab.id)
    await host.clear()
    currentEmit(event)
    expect(emit).toHaveBeenCalledOnce()
    pane.unmount()
  })
})
