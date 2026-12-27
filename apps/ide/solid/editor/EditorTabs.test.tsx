import { fireEvent, render } from '@solidjs/testing-library'
import { editorGroupServices as service } from '../../test/editorGroupServices'
import { createSignal, createStore, flush, OBSERVE, reconcile } from 'solid-js'
import { describe, expect, it, vi } from 'vitest'
import { TabsRoot } from '@salpland/ui'
import { EditorTabs } from './EditorTabs'
import { EditorToolbar } from './EditorToolbar'
import type { EditorGroupServices, EditorGroupSnapshot, EditorTabSnapshot } from './contracts'

function tab(id = 'one'): EditorTabSnapshot {
  return {
    id,
    label: `${id}.json`,
    title: `${id}.json`,
    path: `BP/${id}.json`,
    icon: 'braces',
    color: '#ff5252',
    backIcon: 'box',
    preview: false,
    dirty: false,
    saving: false,
    selected: true,
    menu: true,
    collapsed: false,
    count: 1
  }
}
function group(): EditorGroupSnapshot {
  return {
    id: 'main',
    activeTabId: 'one',
    focused: true,
    sections: [{ id: 'files', group: null, tabs: [tab()] }],
    canSplit: true,
    toolbar: [],
    controls: [],
    featureMenu: null,
    rename: null,
    dropHint: null,
    pane: 'unsupported',
    paneKey: 'one',
    fontSize: 13
  }
}
function fixture(initial: EditorGroupSnapshot) {
  const commands = service()
  const [state, setState] = createStore(initial)
  const view = render(() => (
    <TabsRoot
      value={state.activeTabId ?? ''}
      onValueChange={commands.select}
      activationMode="manual"
    >
      <EditorTabs
        group={state}
        services={commands}
        panelId="editor"
        tabsRef={() => {}}
        insertRef={() => {}}
      />
    </TabsRoot>
  ))
  flush()
  return {
    view,
    commands,
    publish: (next: EditorGroupSnapshot) => {
      setState(draft => reconcile(next, 'id')(draft))
      flush()
    }
  }
}

describe('native editor tab chrome', () => {
  it('projects expanded group identity and delegates keyboard, context and menu actions independently', () => {
    const initial = group()
    initial.sections = [
      {
        id: 'animals',
        group: {
          id: 'animals',
          label: 'Animals',
          expanded: true,
          count: 2,
          dirty: true,
          color: '#ff5252'
        },
        tabs: [tab(), { ...tab('two'), selected: false }]
      }
    ]
    const { view, commands } = fixture(initial)
    const header = view.getByRole('button', { name: 'Collapse group Animals, 2 open files' })
    expect(view.getByRole('img', { name: 'Unsaved changes' })).not.toBeNull()
    header.focus()
    flush()
    expect(document.activeElement).toBe(header)
    fireEvent.mouseDown(header)
    fireEvent.mouseUp(header)
    fireEvent.click(header)
    expect(commands.toggleGroup).toHaveBeenCalledExactlyOnceWith('one')
    vi.mocked(commands.toggleGroup).mockClear()
    fireEvent.keyDown(header, { key: 'ArrowLeft' })
    expect(commands.toggleGroup).toHaveBeenCalledExactlyOnceWith('one')
    fireEvent.contextMenu(header)
    fireEvent.keyDown(header, { key: 'F10', shiftKey: true })
    expect(commands.openMenu).toHaveBeenCalledTimes(2)
    expect(commands.openMenu).toHaveBeenLastCalledWith('one', true)
    expect(commands.select).not.toHaveBeenCalled()
    expect(commands.tabEvent).not.toHaveBeenCalled()
    expect(header.querySelector('button')).toBeNull()
    expect(view.getByRole('button', { name: 'Actions for Animals' }).closest('button')).not.toBe(
      header
    )
  })

  it('retains a collapsed section representative while its active file changes and dispatches current IDs', () => {
    const initial = group()
    initial.sections = [
      {
        id: 'animals',
        group: { id: 'animals', label: 'Animals', expanded: false, count: 2, dirty: false },
        tabs: [{ ...tab(), label: 'Animals', collapsed: true, count: 2 }]
      }
    ]
    const { view, commands, publish } = fixture(initial)
    const item = view.getByRole('tab')
    const close = view.getByRole('button', { name: 'Close Animals' })
    item.focus()
    publish({
      ...initial,
      activeTabId: 'two',
      sections: [
        {
          ...initial.sections[0]!,
          tabs: [{ ...tab('two'), label: 'Animals', collapsed: true, count: 2 }]
        }
      ]
    })
    expect(view.getByRole('tab')).toBe(item)
    expect(view.getByRole('button', { name: 'Close Animals' })).toBe(close)
    expect(item.getAttribute('data-tab-id')).toBe('two')
    expect(document.activeElement).toBe(item)
    fireEvent.click(view.getByRole('button', { name: 'Expand tab group Animals' }))
    fireEvent.click(close)
    expect(commands.toggleGroup).toHaveBeenCalledExactlyOnceWith('two')
    expect(commands.close).toHaveBeenCalledExactlyOnceWith('two')
    expect(commands.tabEvent).not.toHaveBeenCalled()
    fireEvent.dblClick(view.getByRole('button', { name: 'Show files & actions' }))
    expect(commands.pin).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'absorbs a standalone tab into a collapsed section while incoming selected is %s',
    incomingSelected => {
      const capture = OBSERVE!.diagnostics.capture()
      const initial = group()
      initial.activeTabId = incomingSelected ? 'two' : 'one'
      initial.sections = [
        {
          id: 'animals',
          group: { id: 'animals', label: 'Animals', expanded: false, count: 1, dirty: false },
          tabs: [{ ...tab(), label: 'Animals', collapsed: true, selected: !incomingSelected }]
        },
        { id: 'two', group: null, tabs: [{ ...tab('two'), selected: incomingSelected }] }
      ]
      const { view, commands, publish } = fixture(initial)
      try {
        const representative = view.getAllByRole('tab')[0]!
        const incoming = view.getAllByRole('tab')[1]!
        incoming.focus()
        flush()
        // The owner merges the dropped tab into the collapsed section and publishes it.
        publish({
          ...initial,
          sections: [
            {
              ...initial.sections[0]!,
              group: { ...initial.sections[0]!.group!, count: 2 },
              tabs: [
                {
                  ...tab(incomingSelected ? 'two' : 'one'),
                  label: 'Animals',
                  collapsed: true,
                  count: 2
                }
              ]
            }
          ]
        })
        flush()
        expect(view.getAllByRole('tab')).toHaveLength(1)
        expect(view.getByRole('tab')).toBe(representative)
        expect(representative.getAttribute('aria-selected')).toBe('true')
        fireEvent.click(view.getByRole('button', { name: 'Expand tab group Animals' }))
        expect(commands.toggleGroup).toHaveBeenLastCalledWith(incomingSelected ? 'two' : 'one')
        expect(
          capture.events.filter(event =>
            /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
          )
        ).toEqual([])
      } finally {
        capture.stop()
      }
    }
  )

  it('keeps one dirty/close slot while saving replaces the leading icon and refreshes preserve tab DOM', () => {
    const initial = group()
    initial.sections[0]!.tabs[0]!.dirty = true
    const { view, publish } = fixture(initial)
    const item = view.getByRole('tab')
    const close = view.getByRole('button', { name: 'Close one.json' })
    const slot = item.querySelector('[data-tab-close-slot]')
    expect(item.querySelectorAll('[data-tab-close-slot]')).toHaveLength(1)
    expect(slot?.contains(close)).toBe(true)
    expect(view.getByRole('img', { name: 'one.json has unsaved changes' })).not.toBeNull()
    publish({
      ...initial,
      sections: [{ ...initial.sections[0]!, tabs: [{ ...tab(), saving: true, dirty: true }] }]
    })
    expect(view.getByRole('tab')).toBe(item)
    expect(item.querySelector('[data-tab-close-slot]')).toBe(slot)
    expect(view.getByRole('button', { name: 'Close one.json' })).toBe(close)
    expect(item.querySelector('[data-file-tab-icon="active"] .salp-spinner')).not.toBeNull()
    expect(view.queryByRole('img', { name: 'one.json has unsaved changes' })).toBeNull()
    expect(close.textContent).toBe('')
    publish(initial)
    expect(item.querySelector('[data-file-tab-icon="active"] [data-icon="braces"]')).not.toBeNull()
    expect(item.querySelector('[data-tab-close-slot]')).toBe(slot)
  })
})

it('keeps native toolbar buttons reactive and targets the current service owner without diagnostics', () => {
  const capture = OBSERVE!.diagnostics.capture()
  const first = service()
  const second = service()
  const initial = group()
  initial.toolbar = [
    {
      id: 'edit',
      placement: 'start',
      entries: [
        {
          id: 'format',
          type: 'action',
          title: 'Format document',
          icon: 'braces',
          control: 'toggle',
          pressed: false
        }
      ]
    }
  ]
  const [state, setState] = createStore(initial)
  let update!: (value: EditorGroupServices) => unknown
  const view = render(() => {
    const [commands, setCommands] = createSignal(first)
    update = setCommands
    return <EditorToolbar group={state} services={commands()} />
  })
  try {
    flush()
    const button = view.getByRole('button', { name: 'Format document', pressed: false })
    update(second)
    setState(draft => {
      draft.toolbar[0]!.entries[0]!.pressed = true
    })
    flush()
    expect(view.getByRole('button', { name: 'Format document', pressed: true })).toBe(button)
    fireEvent.click(button)
    expect(second.runAction).toHaveBeenCalledExactlyOnceWith('format')
    expect(first.runAction).not.toHaveBeenCalled()
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
  } finally {
    capture.stop()
  }
})
