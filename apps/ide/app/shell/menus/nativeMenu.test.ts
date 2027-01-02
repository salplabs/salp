// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { nativeAccelerator, nativeMenuGroups } from './nativeMenu'
import type { ActionContext, AppMenuGroup } from '../actions/actions'
import { setKeybindOverride } from '../actions/keybinds'

describe('native application menu projection', () => {
  it('preserves platform accelerators and punctuation', () => {
    expect(nativeAccelerator({ key: 'z', primary: true, shift: true }, true)).toBe('Cmd+Shift+Z')
    expect(nativeAccelerator({ key: ',', primary: true }, false)).toBe('Ctrl+Comma')
    expect(nativeAccelerator(undefined, true)).toBeUndefined()
  })
  it('resolves canonical state in nested menu actions and preserves separators', () => {
    const context = { hasProject: true, dirtyCount: 1, editorFocused: true } as ActionContext
    const groups = [
      {
        id: 'edit',
        label: 'Edit',
        entries: [
          {
            type: 'action',
            action: {
              id: 'save',
              title: 'Save',
              defaultKeybind: { key: 's', primary: true },
              when: (value: ActionContext) => value.dirtyCount > 0
            }
          },
          { type: 'separator' },
          {
            type: 'submenu',
            label: 'View',
            disabled: true,
            entries: [
              {
                type: 'action',
                action: { id: 'checked', title: 'Grid', control: 'toggle', pressed: true }
              }
            ]
          }
        ]
      }
    ] as AppMenuGroup[]
    expect(nativeMenuGroups(groups, context, true)).toEqual([
      {
        label: 'Edit',
        entries: [
          {
            type: 'action',
            id: 'save',
            title: 'Save',
            icon: undefined,
            accelerator: 'Cmd+S',
            enabled: true,
            checked: undefined
          },
          { type: 'separator' },
          {
            type: 'submenu',
            label: 'View',
            icon: undefined,
            enabled: false,
            entries: [
              {
                type: 'action',
                id: 'checked',
                title: 'Grid',
                icon: undefined,
                accelerator: undefined,
                enabled: true,
                checked: true
              }
            ]
          }
        ]
      }
    ])
    context.dirtyCount = 0
    expect(nativeMenuGroups(groups, context, false)[0]!.entries[0]).toMatchObject({
      enabled: false,
      accelerator: 'Ctrl+S'
    })
  })
})

it('shows a chord in the title because menus cannot bind one', () => {
  const chord = { key: 'k', primary: true, second: { key: 's' } }
  const groups = [
    {
      id: 'File',
      entries: [
        { type: 'action', action: { id: 'demo.chord', title: 'Save', defaultKeybind: chord } }
      ]
    }
  ] as AppMenuGroup[]
  const context = { hasProject: true, dirtyCount: 0 }
  const entry = () => nativeMenuGroups(groups, context, true)[0]!.entries[0]
  expect(entry()).toMatchObject({ title: 'Save [⌘K S]', accelerator: undefined })
  setKeybindOverride('demo.chord', [chord, { key: 'j', primary: true }])
  try {
    expect(entry()).toMatchObject({ title: 'Save', accelerator: 'Cmd+J' })
  } finally {
    setKeybindOverride('demo.chord', null)
  }
})

it('uses native responder commands for focused form text and restores editor commands outside it', () => {
  const commands = ['undo', 'redo', 'copy', 'cut', 'paste', 'selectAll']
  const groups = [
    {
      id: 'Edit',
      label: 'Edit',
      entries: commands.map(command => ({
        type: 'action',
        action: { id: `work.${command}`, title: command, disabled: false }
      }))
    }
  ] as AppMenuGroup[]
  const context = { hasProject: false, dirtyCount: 0, inputFocused: true }
  const native = nativeMenuGroups(groups, context, true)[0]!.entries
  expect(native.map(entry => entry.type === 'action' && entry.id)).toEqual(
    commands.map(command => `salp:native-edit:${command}`)
  )
  expect(native.every(entry => entry.type === 'action' && entry.enabled)).toBe(true)
  for (const [focused, mac] of [
    [false, true],
    [true, false]
  ]) {
    const editor = nativeMenuGroups(groups, { ...context, inputFocused: focused }, mac!)[0]!.entries
    expect(editor.map(entry => entry.type === 'action' && entry.id)).toEqual(
      commands.map(command => `work.${command}`)
    )
    expect(editor.every(entry => entry.type === 'action' && entry.enabled)).toBe(true)
  }
})

it('uses native Paste for a focused text editor and native Copy for selected popover text', () => {
  const groups = [
    {
      id: 'Edit',
      label: 'Edit',
      entries: ['copy', 'cut', 'paste'].map(command => ({
        type: 'action',
        action: { id: `work.${command}`, title: command, disabled: false }
      }))
    }
  ] as AppMenuGroup[]
  const editor = nativeMenuGroups(
    groups,
    {
      hasProject: true,
      dirtyCount: 0,
      browserPasteAvailable: true,
      browserCopyAvailable: true
    },
    true
  )[0]!.entries
  expect(editor.map(entry => entry.type === 'action' && entry.id)).toEqual([
    'salp:native-edit:copy',
    'work.cut',
    'salp:native-edit:paste'
  ])
})

it('retains disabled input commands instead of installing always-enabled native responder items', () => {
  const groups = [
    {
      id: 'Edit',
      entries: [
        { type: 'action', action: { id: 'work.copy', title: 'Copy', disabled: false } },
        { type: 'action', action: { id: 'work.cut', title: 'Cut', disabled: true } },
        { type: 'action', action: { id: 'work.paste', title: 'Paste', disabled: true } }
      ]
    }
  ] as AppMenuGroup[]
  const entries = nativeMenuGroups(
    groups,
    { hasProject: false, dirtyCount: 0, inputFocused: true },
    true
  )[0]!.entries
  expect(entries).toMatchObject([
    { id: 'salp:native-edit:copy', enabled: true },
    { id: 'work.cut', enabled: false },
    { id: 'work.paste', enabled: false }
  ])
})
