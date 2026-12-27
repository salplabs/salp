import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { Icon, Kbd } from './primitives'
import { createIconRegistry, IconProvider, registerBundledIcon } from './icon-registry'
import { CHORD_SEPARATOR, keyboardCombo, keyboardKey } from './keyboard-key'
import { ContextMenu, type MenuItem } from './overlays'

const agent = '<path d="M2 2h12v12H2z" fill="currentColor"/>'
const alternate = '<circle cx="8" cy="8" r="6" fill="currentColor"/>'

describe('local icon collections', () => {
  it('resolves imported trusted glyphs synchronously and restores them after extension overrides', () => {
    const name = registerBundledIcon('lucide:bundled-fixture', {
      body: agent,
      width: 16,
      height: 18
    })
    expect(name).toBe('lucide:bundled-fixture')
    const registry = createIconRegistry()
    expect(registry.resolve(name)).toMatchObject({ body: agent, width: 16, height: 18 })
    const remove = registry.register({
      prefix: 'lucide',
      icons: { 'bundled-fixture': { body: alternate } }
    })
    expect(registry.resolve(name)?.body).toBe(alternate)
    remove()
    expect(registry.resolve(name)?.body).toBe(agent)
  })

  it('resolves names offline, updates mounted icons, and releases its subscription', () => {
    const registry = createIconRegistry()
    const subscribe = registry.subscribe.bind(registry)
    const stopped = vi.fn()
    vi.spyOn(registry, 'subscribe').mockImplementation(listener => {
      const stop = subscribe(listener)
      return () => {
        stopped()
        stop()
      }
    })
    const result = render(() => (
      <IconProvider registry={registry}>
        <Icon name="i-custom-agent" label="Agent" />
      </IconProvider>
    ))
    flush()
    const icon = result.getByRole('img', { name: 'Agent' })
    expect(icon.hasAttribute('data-missing')).toBe(true)
    const remove = registry.register({ prefix: 'custom', width: 16, height: 16, icons: { agent } })
    flush()
    expect(result.getByRole('img', { name: 'Agent' })).toBe(icon)
    expect(icon.hasAttribute('data-missing')).toBe(false)
    expect(icon.querySelector('svg')!.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(icon.querySelector('svg')!.innerHTML).toContain('M2 2h12v12H2z')
    remove()
    flush()
    expect(icon.hasAttribute('data-missing')).toBe(true)
    result.unmount()
    expect(stopped).toHaveBeenCalledOnce()
    registry.register({ prefix: 'custom', icons: { agent } })
    expect(stopped).toHaveBeenCalledOnce()
  })

  it('restores registered overrides in either disposal order and keeps built-in aliases available', () => {
    const registry = createIconRegistry([{ prefix: 'custom', icons: { agent } }])
    expect(registry.resolve('custom:agent')?.body).toBe(agent)
    const first = registry.register({ prefix: 'lucide', icons: { search: agent } })
    const second = registry.register({ prefix: 'lucide', icons: { search: alternate } })
    expect(registry.resolve('  I-LUCIDE-SEARCH ')?.body).toBe(alternate)
    first()
    expect(registry.resolve('search')?.body).toBe(alternate)
    second()
    expect(registry.resolve('lucide:search')?.body).not.toBe(alternate)
    expect(registry.resolve('mdi:code-json')?.body).toBeDefined()
    expect(registry.resolve('<script>alert(1)</script>')).toBeUndefined()
  })

  it('renders event-prepared menu descriptors under their registry owner, including nested and disabled actions', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    try {
      const names = [
        'columns-2',
        'panels-top-left',
        'file-plus',
        'scissors',
        'clipboard-paste',
        'copy-plus',
        'link',
        'link-2',
        'pencil',
        'trash-2'
      ]
      const registry = createIconRegistry([
        {
          prefix: 'lucide',
          icons: Object.fromEntries(
            names.map(name => [
              name,
              { body: `<path data-source="${name}" d="M2 2h12v12H2z" fill="currentColor"/>` }
            ])
          )
        },
        {
          prefix: 'project',
          width: 32,
          height: 16,
          icons: { tool: { body: alternate, left: -2, top: 1 } }
        }
      ])
      render(() => {
        const [groups, setGroups] = createSignal<MenuItem[][]>([])
        return (
          <IconProvider registry={registry}>
            <ContextMenu ariaLabel="Runtime actions" groups={groups()}>
              <button
                onContextMenu={() => {
                  // This callback runs outside the render owner. It must construct data, not Icon JSX.
                  setGroups([
                    names.map((name, index) => ({
                      id: name,
                      label: `Action ${name}`,
                      iconName:
                        index % 3 === 0
                          ? `i-lucide-${name}`
                          : index % 3 === 1
                            ? `lucide:${name}`
                            : name,
                      disabled: index === 2,
                      checked: index === 1 ? true : undefined
                    })),
                    [
                      {
                        id: 'nested',
                        label: 'Open with',
                        iconName: 'project:tool',
                        children: [
                          [{ id: 'tool', label: 'Nested tool', iconName: 'i-project-tool' }]
                        ]
                      }
                    ]
                  ])
                }}
              >
                Project file
              </button>
            </ContextMenu>
          </IconProvider>
        )
      })
      flush()
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Project file' }), {
        button: 2,
        clientX: 20,
        clientY: 20
      })
      flush()
      for (const name of names) {
        const row = screen.getByRole(name === 'panels-top-left' ? 'menuitemcheckbox' : 'menuitem', {
          name: `Action ${name}`
        })
        const icon = row.querySelector<HTMLElement>('.salp-menu-item-icon .salp-icon')
        expect(icon?.hasAttribute('data-missing'), name).toBe(false)
        expect(icon?.querySelector('path')?.getAttribute('data-source'), name).toBe(name)
      }
      const submenu = screen.getByRole('menuitem', { name: 'Open with' })
      submenu.focus()
      fireEvent.keyDown(submenu, { key: 'ArrowRight' })
      flush()
      const nested = await screen.findByRole('menuitem', { name: 'Nested tool' })
      expect(nested.querySelector('.salp-icon[data-missing]')).toBeNull()
      expect(nested.querySelector('svg')?.getAttribute('viewBox')).toBe('-2 1 32 16')
      expect(capture.events.filter(event => event.code.startsWith('NO_OWNER_'))).toEqual([])
    } finally {
      capture.stop()
    }
  })
})

describe('shared keyboard keys', () => {
  it('formats aliases and display strings consistently across menus, tooltips, and platform changes', () => {
    let changePlatform!: (value: 'mac' | 'windows') => unknown
    const result = render(() => {
      const [platform, setPlatform] = createSignal<'mac' | 'windows'>('mac')
      changePlatform = setPlatform
      return (
        <div>
          <Kbd value="mod" platform={platform()} />
          <Kbd>Enter</Kbd>
          <Kbd>ArrowLeft</Kbd>
          <Kbd>⌘</Kbd>
        </div>
      )
    })
    flush()
    const keys = result.container.querySelectorAll('kbd')
    // Keys without a platform follow this one (jsdom isn't Apple), which ui-sdk writes out in words.
    expect([...keys].map(key => key.textContent)).toEqual(['⌘', 'Enter', 'Left', '⌘'])
    expect(keys[0]!.getAttribute('aria-label')).toBe('Command')
    expect(keys[2]!.getAttribute('aria-label')).toBe('Arrow Left')
    changePlatform('windows')
    flush()
    expect(keys[0]!.textContent).toBe('Ctrl')
    expect(keys[0]!.getAttribute('aria-label')).toBe('Control')
    expect(keyboardKey('alt', 'mac')).toEqual({ label: '⌥', description: 'Option' })
    expect(keyboardKey('alt', 'windows')).toEqual({ label: 'Alt' })
    expect(keyboardKey('+', 'mac')).toEqual({ label: '+' })
    expect(keyboardKey('F12', 'windows')).toEqual({ label: 'F12' })
    expect(keyboardKey('enter', 'mac')).toEqual({ label: '↩', description: 'Enter' })
    expect(keyboardKey('escape', 'windows')).toEqual({ label: 'Esc', description: 'Escape' })
    expect(keyboardKey('meta', 'linux')).toEqual({ label: 'Super' })
    expect(keyboardCombo(['mod', 'shift', 'C'], 'mac')).toEqual({
      label: '⌘⇧C',
      description: 'Command Shift C'
    })
    expect(keyboardCombo(['mod', 'C'], 'windows')).toEqual({
      label: 'Ctrl+C',
      description: 'Control C'
    })
    expect(keyboardCombo(['F2'], 'windows')).toEqual({ label: 'F2' })
    expect(keyboardCombo(['mod', 'K', CHORD_SEPARATOR, 'S'], 'mac')).toEqual({
      label: '⌘K S',
      description: 'Command K then S'
    })
  })
})

describe('host local icon loader', () => {
  it('resolves dynamically chosen names once for all mounted icons and keeps bundled glyphs synchronous', async () => {
    let resolve!: (icon: { body: string; width: number; height: number }) => void
    const load = vi.fn(
      () =>
        new Promise<{ body: string; width: number; height: number }>(done => {
          resolve = done
        })
    )
    const registry = createIconRegistry([], { load })
    const result = render(() => (
      <IconProvider registry={registry}>
        <Icon name={['lucide', 'airplay'].join(':')} label="First dynamic icon" />
        <Icon name="i-lucide-airplay" label="Second dynamic icon" />
        <Icon name="box" label="Camera projection" />
      </IconProvider>
    ))
    flush()
    const camera = result.getByRole('img', { name: 'Camera projection' })
    expect(camera.hasAttribute('data-missing')).toBe(false)
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    resolve({ body: agent, width: 16, height: 16 })
    await vi.waitFor(() => {
      flush()
      for (const label of ['First dynamic icon', 'Second dynamic icon']) {
        const icon = result.getByRole('img', { name: label })
        expect(icon.hasAttribute('data-missing')).toBe(false)
        expect(icon.querySelector('svg')?.innerHTML).toContain('M2 2h12v12H2z')
        expect(icon.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 16 16')
      }
    })
    expect(load).toHaveBeenCalledWith('airplay')
    result.unmount()
  })

  it('does not cache failed lookups and ignores a late result for a departed name', async () => {
    let setName!: (name: string) => void
    let finish!: (icon: { body: string }) => void
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('local asset temporarily unavailable'))
      .mockImplementationOnce(
        () =>
          new Promise<{ body: string }>(resolve => {
            finish = resolve
          })
      )
      .mockResolvedValue({ body: alternate })
    const registry = createIconRegistry([], { load })
    const result = render(() => {
      const [name, change] = createSignal('airplay')
      setName = change
      return (
        <IconProvider registry={registry}>
          <Icon name={name()} label="Dynamic icon" />
        </IconProvider>
      )
    })
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    await Promise.resolve()
    flush()
    setName('box')
    flush()
    setName('airplay')
    flush()
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
    setName('square')
    flush()
    finish({ body: agent })
    await Promise.resolve()
    flush()
    const icon = result.getByRole('img', { name: 'Dynamic icon' })
    expect(icon.getAttribute('data-icon')).toBe('square')
    expect(icon.querySelector('svg')?.innerHTML).not.toContain('M2 2h12v12H2z')
    expect(icon.hasAttribute('data-missing')).toBe(false)
    result.unmount()
  })
})
