import { flush } from 'solid-js'
import { describe, expect, it } from 'vitest'
import { createWorkbenchHost } from '../runtime/host'
import { createShellOutlets, mountSolidShell } from './mountShell'
import { createApplicationLifetime } from '../appLifetime'
import { waitFor } from '@testing-library/dom'

describe('shell presentation replacement', () => {
  it('rebuilds one open popover with its current trigger after presentation replacement', async () => {
    const host = createWorkbenchHost()
    const snapshot = host.getSnapshot()
    host.publish({
      ...snapshot,
      ready: true,
      hasEditor: true,
      library: { ...snapshot.library, visible: false },
      editor: {
        focusedGroupId: 'main',
        widths: ['100%'],
        groups: [
          {
            id: 'main',
            activeTabId: 'one',
            focused: true,
            canSplit: false,
            controls: [],
            toolbar: [],
            rename: null,
            dropHint: null,
            pane: 'unsupported',
            paneKey: 'one:file',
            fontSize: 13,
            sections: [
              {
                id: 'one',
                group: null,
                tabs: [
                  {
                    id: 'one',
                    label: 'one.json',
                    title: 'one.json',
                    path: 'one.json',
                    icon: 'file',
                    preview: false,
                    dirty: false,
                    saving: false,
                    selected: true,
                    menu: true,
                    collapsed: false,
                    count: 1
                  }
                ]
              }
            ],
            featureMenu: {
              open: true,
              tabId: 'one',
              group: false,
              title: 'Connected files',
              path: 'one.json',
              icon: 'files',
              mode: 'connected',
              groups: [],
              selectedGroupId: null,
              sections: [],
              actions: [],
              loading: false,
              error: null,
              status: null,
              fileItems: [],
              query: '',
              filesLoading: false,
              filesError: null
            }
          }
        ]
      }
    })
    const root = document.createElement('div')
    document.body.append(root)
    const outlets = createShellOutlets()
    const lifetime = createApplicationLifetime(async () => ({ host, outlets, dispose() {} }))
    const mount = async () => (owner: { host: typeof host; outlets: typeof outlets }) =>
      mountSolidShell(root, owner.host, undefined, owner.outlets).dispose
    try {
      await lifetime.refresh(mount)
      flush()
      await waitFor(() => expect(document.querySelectorAll('.salp-popover')).toHaveLength(1))
      const original = document.querySelector('.salp-popover')!
      const originalTrigger = root.querySelector('[aria-label="Show files & actions"]')!
      expect(originalTrigger.getAttribute('aria-controls')).toBe(original.id)
      await lifetime.refresh(mount)
      flush()
      await waitFor(() => expect(document.querySelectorAll('.salp-popover')).toHaveLength(1))
      const current = document.querySelector('.salp-popover')!
      const trigger = root.querySelector('[aria-label="Show files & actions"]')!
      expect(original.isConnected).toBe(false)
      expect(trigger).not.toBe(originalTrigger)
      expect(trigger.getAttribute('aria-controls')).toBe(current.id)
      expect(current.id).not.toBe(original.id)
    } finally {
      lifetime.dispose()
      root.remove()
    }
  })

  it('retains canonical navigation and borrowed outlet DOM across an entry refresh', async () => {
    const host = createWorkbenchHost()
    const snapshot = host.getSnapshot()
    host.publish({
      ...snapshot,
      ready: true,
      hasEditor: true,
      library: { ...snapshot.library, visible: false },
      navigation: {
        ...snapshot.navigation,
        mobileViewport: true,
        activePanel: 'editor',
        mobilePane: null
      }
    })
    const root = document.createElement('div')
    document.body.append(root)
    const outlets = createShellOutlets()
    const retained = document.createElement('input')
    retained.setAttribute('aria-label', 'Retained feature editor')
    retained.value = 'unsaved feature state'
    outlets.editor.append(retained)
    const lifetime = createApplicationLifetime(async () => ({ host, outlets, dispose() {} }))
    const mount = async () => (owner: { host: typeof host; outlets: typeof outlets }) =>
      mountSolidShell(root, owner.host, undefined, owner.outlets).dispose
    try {
      await lifetime.refresh(mount)
      flush()
      const originalSection = root.querySelector<HTMLElement>('[aria-label="Editor workspace"]')!
      expect(originalSection.hidden).toBe(false)
      expect(retained.isConnected).toBe(true)
      await lifetime.refresh(mount)
      flush()
      const currentSection = root.querySelector<HTMLElement>('[aria-label="Editor workspace"]')!
      expect(currentSection).not.toBe(originalSection)
      expect(currentSection.hidden).toBe(false)
      expect(host.getSnapshot().navigation.activePanel).toBe('editor')
      expect(currentSection.contains(outlets.editor)).toBe(true)
      expect(outlets.editor.querySelector('input')).toBe(retained)
      expect(retained.value).toBe('unsaved feature state')
    } finally {
      lifetime.dispose()
      root.remove()
    }
  })
})

it('treats mobile Output as a selected content destination and keeps its navigation node stable', () => {
  const host = createWorkbenchHost()
  const base = host.getSnapshot()
  const items = (active: string) => [
    {
      id: 'editor',
      label: 'Editor',
      icon: 'file-code',
      disabled: false,
      active: active === 'editor',
      kbds: []
    },
    {
      id: 'build',
      label: 'Output',
      icon: 'panel-bottom',
      disabled: false,
      active: active === 'build',
      kbds: []
    }
  ]
  host.publish({
    ...base,
    ready: true,
    hasEditor: true,
    library: { ...base.library, visible: false },
    navigation: {
      ...base.navigation,
      mobileViewport: true,
      activePanel: 'build',
      mobile: items('build')
    }
  })
  host.attach({
    ...host.commands,
    selectNavigation: id => {
      const current = host.getSnapshot()
      host.publish({
        ...current,
        navigation: { ...current.navigation, activePanel: id, mobile: items(id) }
      })
    }
  })
  const element = document.createElement('div')
  document.body.append(element)
  const shell = mountSolidShell(element, host)
  flush()
  try {
    const nav = element.querySelector('[aria-label="Mobile workbench panels"]')!
    const output = nav.querySelector<HTMLButtonElement>('[aria-label="Output"]')!
    expect(output.getAttribute('aria-current')).toBe('page')
    expect(element.querySelector<HTMLElement>('[aria-label="Output panel"]')!.hidden).toBe(false)
    nav.querySelector<HTMLButtonElement>('[aria-label="Editor"]')!.click()
    flush()
    expect(element.querySelector<HTMLElement>('[aria-label="Output panel"]')!.hidden).toBe(true)
    expect(element.querySelector<HTMLElement>('[aria-label="Editor workspace"]')!.hidden).toBe(
      false
    )
    output.click()
    flush()
    output.click()
    flush()
    expect(host.getSnapshot().navigation.activePanel).toBe('build')
    expect(nav.querySelector('[aria-label="Output"]')).toBe(output)
    expect(output.getAttribute('aria-pressed')).toBe('true')
  } finally {
    shell.dispose()
    element.remove()
  }
})
