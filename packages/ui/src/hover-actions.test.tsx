import { render } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { describe, expect, it, vi } from 'vite-plus/test'
import { EditorPanelHost } from './editor-panels/EditorPanelHost'
import { createEditorPanelLayoutState, type EditorPanelDescriptor } from './editor-panels/model'
import { HOVER_SCOPE_CLASS } from './hover-actions'
import { SectionHeader } from './section'
import { SidebarSection, SidebarView } from './sidebar'
import { TreeActionButton, TreeRow } from './tree'

const action = { id: 'add', label: 'Add', icon: 'plus', run: () => {} }
const scopeOf = (element: Element) =>
  element.closest('.salp-hover-actions')?.closest(`.${HOVER_SCOPE_CLASS}`)

describe('contextual hover actions', () => {
  it('reveals a panel feature action together with its close control on panel hover', () => {
    const panels: EditorPanelDescriptor[] = [
      { id: 'main', label: 'Main', placement: 'center', defaultSize: 0, minSize: 0, maxSize: 0 },
      {
        id: 'issues',
        label: 'Issues',
        placement: 'bottom',
        defaultSize: 160,
        minSize: 80,
        maxSize: 300,
        closable: true
      }
    ]
    const noop = vi.fn()
    const view = render(() => (
      <EditorPanelHost
        layout={{ descriptors: panels, state: createEditorPanelLayoutState(panels) }}
        commands={{
          activate: noop,
          toggle: noop,
          setOpen: noop,
          setCollapsed: noop,
          setSize: noop,
          resetSize: noop,
          resizeEnd: noop
        }}
        width={1200}
        renderHeaderActions={panel =>
          panel.id === 'issues' ? <button type="button">Refresh</button> : undefined
        }
        renderPanel={panel => <p>{panel.id}</p>}
      />
    ))
    flush()
    const refresh = view.getByRole('button', { name: 'Refresh' })
    const close = view.getByRole('button', { name: 'Close Issues panel' })
    expect(refresh.closest('.salp-hover-actions')).toBe(close.closest('.salp-hover-actions'))
    expect(scopeOf(refresh)).toBe(view.getByRole('region', { name: 'Issues' }))
  })

  it('scopes sidebar header actions to their section and view, and standalone headers to themselves', () => {
    const view = render(() => (
      <SidebarView title="Files" icon="files" actions={[{ ...action, label: 'New view item' }]}>
        <SidebarSection id="open" title="Open" actions={[{ ...action, label: 'New file' }]}>
          <SectionHeader title="Nested" actions={[{ ...action, label: 'New nested' }]} />
        </SidebarSection>
      </SidebarView>
    ))
    flush()
    expect(scopeOf(view.getByRole('button', { name: 'New view item' }))).toBe(
      view.getByRole('region', { name: 'Files' })
    )
    expect(scopeOf(view.getByRole('button', { name: 'New file' }))?.className).toContain(
      'salp-sidebar-section'
    )
    expect(scopeOf(view.getByRole('button', { name: 'New nested' }))?.className).toContain(
      'salp-section-header'
    )
  })

  it('pins actions marked always visible', () => {
    const view = render(() => (
      <SectionHeader title="Console" actions={[action]} actionsAlwaysVisible />
    ))
    flush()
    const actions = view.getByRole('button', { name: 'Add' }).closest('.salp-hover-actions')
    expect(actions?.hasAttribute('data-visible')).toBe(true)
  })

  it('hides disabled row actions with enabled ones instead of leaving them visible', () => {
    const view = render(() => (
      <TreeRow
        label="Test World"
        actions={
          <>
            <TreeActionButton icon="eye" label="Open" />
            <TreeActionButton icon="upload" label="Push" disabled />
          </>
        }
      />
    ))
    flush()
    const open = view.getByRole('button', { name: 'Open' })
    const push = view.getByRole('button', { name: 'Push' })
    for (const button of [open, push]) {
      expect(button.classList.contains('salp-hover-actions')).toBe(true)
      expect(button.closest(`.${HOVER_SCOPE_CLASS}`)?.className).toContain('salp-tree-row')
    }
  })
})
