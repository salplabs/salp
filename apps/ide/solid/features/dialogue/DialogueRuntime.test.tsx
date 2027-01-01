import { blankJsoncComments } from '@salplabs/json-source'
import { expectNoReactiveWarnings } from '../../../test/reactiveWarnings'
import { fireEvent, render } from '@solidjs/testing-library'
import { OBSERVE, flush } from 'solid-js'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { within } from '@testing-library/dom'
import { whenSettled as settledTick } from '~/runtime/settled'
import { canonicalFeatureFixture } from '../../runtime/editor/remainders/canonicalFeatureFixture'
import { dialogueActionAdapter } from '../../../app/features/dialogue/dialogueActionAdapter'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import { DialogueEditor } from './DialogueEditor'

beforeEach(() => {
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  cleanups.push(() => canvas.mockRestore())
})
const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
})
const source = JSON.stringify({
  format_version: '1.17.0',
  'minecraft:npc_dialogue': {
    scenes: [
      {
        scene_tag: 'first',
        npc_name: 'Guide',
        text: 'Hello',
        buttons: [{ name: 'Next', commands: ['/dialogue change @e second'] }]
      },
      { scene_tag: 'second', text: 'Goodbye' }
    ]
  }
})
it('offers one target per tag while keeping every scene in a file with duplicates', async () => {
  const documentValue = JSON.parse(source)
  documentValue['minecraft:npc_dialogue'].scenes.push({ scene_tag: 'second', text: 'Other' })
  const text = JSON.stringify(documentValue)
  const f = await canonicalFeatureFixture('dialogue', text, modelValue => ({
    modelValue,
    documentKey: 'guide'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  fireEvent.click(view.getByRole('button', { name: 'Show Target scene options' }))
  const first = await within(document.body).findByRole('option', { name: 'first' })
  const list = within(first.closest<HTMLElement>('[role=listbox]')!)
  expect(list.getAllByRole('option').map(option => option.textContent?.trim())).toEqual([
    'first',
    'second'
  ])
  expect(f.resource.source.value).toBe(text)
})

it('edits native dialogue through canonical history, remains editable after toolbar echoes, and rejects readonly writes', async () => {
  const capture = OBSERVE!.diagnostics.capture()
  cleanups.push(() => capture.stop())
  const f = await canonicalFeatureFixture('dialogue', source, modelValue => ({
    modelValue,
    filePath: 'BP/dialogue/guide.json',
    documentKey: 'guide'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await vi.waitFor(() => {
    flush()
    expect(f.adapter.handle()).toBeTruthy()
  })
  f.chrome[1](f.adapter.handle())
  const published = vi.fn(),
    stop = f.model().subscribe(published)
  cleanups.push(stop)
  const input = view.getByRole('textbox', { name: 'Dialogue text' })
  fireEvent.input(input, { target: { value: 'Welcome' } })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.resource.source.value).toContain('Welcome')
  expect(f.resource.history.undoSize).toBe(1)
  expect(view.getByRole('textbox', { name: 'Dialogue text' })).toBe(input)
  await f.adapter.handle()!.undo!()
  flush()
  await settledTick()
  expect(f.resource.source.value).toBe(source)
  await f.adapter.handle()!.redo!()
  flush()
  await f.resource.save()
  expect(f.saved()).toContain('Welcome')
  expect(f.resource.dirty.value).toBe(false)
  f.readonly[1](true)
  flush()
  await settledTick()
  const before = f.resource.source.value
  await f.adapter.handle()!.capabilities!.dialogue!.addScene!()
  await f.resource.flush()
  expect(f.resource.source.value).toBe(before)
  expect(published.mock.calls.length).toBeLessThan(20)
  expectNoReactiveWarnings(capture)
})
it('opens a file with the panels as its last tab left them', async () => {
  const open = async () => {
    const f = await canonicalFeatureFixture(
      'dialogue',
      source,
      // What the tab bar knows about a tab that was just opened.
      modelValue => ({ modelValue, actionState: dialogueActionAdapter.getState({}) }),
      true,
      JSON.parse,
      {
        workspaceKey: 'project:guide',
        tab: { id: 'view', kind: 'dialogue', path: 'BP/dialogue/guide.json' }
      } as Partial<EditorSession>
    )
    const view = render(() => <DialogueEditor model={f.model()} />)
    await vi.waitFor(() => {
      flush()
      expect(f.adapter.handle()?.panels).toBeTruthy()
    })
    return {
      panels: f.adapter.handle()!.panels!,
      close() {
        view.unmount()
        f.dispose()
      }
    }
  }
  const first = await open()
  const wasOpen = first.panels.isVisible('map')
  first.panels.toggle('map')
  first.close()
  const again = await open()
  cleanups.push(again.close)
  expect(again.panels.isVisible('map')).toBe(!wasOpen)
})
it('admits only after canonical context arrives and captures final handle state before revoking retired commands', async () => {
  const f = await canonicalFeatureFixture(
    'dialogue',
    source,
    modelValue => ({ modelValue, documentKey: 'guide' }),
    false
  )
  cleanups.push(f.dispose)
  expect(f.adapter.pane()).toBeNull()
  f.ready[1](true)
  await settledTick()
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  await vi.waitFor(() => {
    flush()
    expect(f.adapter.handle()).toBeTruthy()
  })
  const handle = f.adapter.handle()!
  f.selectSession(null)
  await handle.capabilities!.dialogue!.addScene!()
  await f.resource.flush()
  expect(f.resource.source.value).toBe(source)
  expect(f.adapter.pane()).toBeNull()
})
it('edits authored rich text in place without dropping sibling, nested, or extension fields', async () => {
  const richSource = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [
        {
          scene_tag: 'rich',
          text: {
            rawtext: [
              { text: 'Original', custom: 'preserved' },
              { translate: 'dialogue.welcome', with: ['Friend'] }
            ],
            customEnvelope: true
          }
        }
      ]
    }
  })
  const f = await canonicalFeatureFixture('dialogue', richSource, modelValue => ({
    modelValue,
    documentKey: 'rich'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  const input = view
    .getAllByRole('textbox', { name: 'Text' })
    .find(element => (element as HTMLTextAreaElement).value === 'Original')!
  fireEvent.input(input, { target: { value: 'Edited' } })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].text).toEqual({
    rawtext: [
      { text: 'Edited', custom: 'preserved' },
      { translate: 'dialogue.welcome', with: ['Friend'] }
    ],
    customEnvelope: true
  })
  expect(view.getAllByRole('textbox', { name: 'Text' })).toContain(input)
  await f.resource.undo()
  expect(f.resource.source.value).toBe(richSource)
})

it('retains the raw rich-text JSON editor for values outside the visual builder', async () => {
  const richSource = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [{ scene_tag: 'rich', text: { rawtext: [{ text: 'Hello', custom: 'before' }] } }]
    }
  })
  const f = await canonicalFeatureFixture('dialogue', richSource, modelValue => ({
    modelValue,
    documentKey: 'rich'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  fireEvent.click(view.getByRole('button', { name: 'Raw text JSON' }))
  flush()
  const input = view.getByRole('textbox', { name: 'Raw text JSON' }) as HTMLTextAreaElement
  fireEvent.input(input, { target: { value: '{' } })
  flush()
  await f.resource.flush()
  expect(input.value).toBe('{')
  expect(f.resource.source.value).toBe(richSource)
  const text = { rawtext: [{ text: 'Hello', custom: 'after' }], customEnvelope: true }
  fireEvent.input(input, { target: { value: JSON.stringify(text) } })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].text).toEqual(text)
  await f.resource.undo()
  flush()
  await settledTick()
  expect(f.resource.source.value).toBe(richSource)
  expect(JSON.parse(input.value)).toEqual({ rawtext: [{ text: 'Hello', custom: 'before' }] })
})

it('offers formatting codes inside rich text without flattening its envelope', async () => {
  const richSource = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [
        {
          scene_tag: 'rich',
          text: { rawtext: [{ text: 'Hello', custom: true }], customEnvelope: true }
        }
      ]
    }
  })
  const f = await canonicalFeatureFixture('dialogue', richSource, modelValue => ({
    modelValue,
    documentKey: 'rich'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  fireEvent.click(
    within(view.getByRole('region', { name: 'Component 1' })).getByRole('button', {
      name: 'Insert formatting code'
    })
  )
  flush()
  fireEvent.click(await within(document.body).findByRole('button', { name: 'Insert §l (Bold)' }))
  await f.resource.flush()
  flush()
  await settledTick()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].text).toEqual({
    rawtext: [{ text: 'Hello§l', custom: true }],
    customEnvelope: true
  })
  await f.resource.undo()
  expect(f.resource.source.value).toBe(richSource)
})

it('preserves a score selector when changing its rich-text component type', async () => {
  const richSource = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [
        {
          scene_tag: 'rich',
          text: { rawtext: [{ score: { name: '@e[tag=guide]', objective: 'quests' } }] }
        }
      ]
    }
  })
  const f = await canonicalFeatureFixture('dialogue', richSource, modelValue => ({
    modelValue,
    documentKey: 'rich'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  fireEvent.click(view.getByRole('button', { name: 'Show Component type options' }))
  fireEvent.click(await within(document.body).findByRole('option', { name: 'Selector' }))
  await f.resource.flush()
  flush()
  await settledTick()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].text).toEqual({
    rawtext: [{ selector: '@e[tag=guide]' }]
  })
})

it('promotes translation string substitutions to a rich-text envelope without losing sibling arguments', async () => {
  const richSource = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [
        {
          scene_tag: 'rich',
          text: { rawtext: [{ translate: 'dialogue.welcome', with: ['Alex', 'friend'] }] }
        }
      ]
    }
  })
  const f = await canonicalFeatureFixture('dialogue', richSource, modelValue => ({
    modelValue,
    documentKey: 'rich'
  }))
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  const argumentsBuilder = view.getAllByLabelText('Rich text components')[1]!
  const argument = within(argumentsBuilder).getAllByRole('textbox', { name: 'Text' })[0]!
  fireEvent.input(argument, { target: { value: 'Sam' } })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].text.rawtext[0].with
  ).toEqual(['Sam', 'friend'])
  fireEvent.click(
    within(argumentsBuilder).getAllByRole('button', { name: 'Show Component type options' })[0]!
  )
  fireEvent.click(await within(document.body).findByRole('option', { name: 'Selector' }))
  await f.resource.flush()
  flush()
  await settledTick()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].text.rawtext[0].with
  ).toEqual({ rawtext: [{ selector: 'Sam' }, { text: 'friend' }] })
  // Typing the argument and changing its type are separate gestures.
  expect(f.resource.history.undoSize).toBe(2)
  await f.resource.undo()
  flush()
  expect(f.resource.source.value).toBe(richSource.replace('Alex', 'Sam'))
  await f.resource.undo()
  flush()
  await settledTick()
  expect(f.resource.source.value).toBe(richSource)
})

async function renderDialogue(text: string) {
  const f = await canonicalFeatureFixture(
    'dialogue',
    text,
    modelValue => ({
      modelValue,
      documentKey: 'guide'
    }),
    true,
    value => JSON.parse(blankJsoncComments(value))
  )
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  return { ...f, view }
}

it('keeps comments and authored spacing inside and between scenes when editing a name', async () => {
  const commented = source
    .replace('"Guide"', '/* speaker */ "Guide"')
    .replace('},{', '}, // next scene\n{')
  const f = await renderDialogue(commented)
  fireEvent.input(f.view.getByRole('textbox', { name: 'NPC name' }), {
    target: { value: 'Guides' }
  })
  await f.resource.flush()
  expect(f.resource.source.value).toBe(commented.replace('"Guide"', '"Guides"'))
})

it('shows an issue while the text next to it is broken', async () => {
  const f = await renderDialogue(source)
  // As in the app, where nobody parses the whole file for this studio.
  f.resource.useParsed(false)
  const { document } = f.resource
  const badge = () => {
    flush()
    return f.view.container.textContent
  }
  expect(badge()).toContain('Valid')
  const end = document.text.length
  document.edit({ changes: [{ from: end - 1, to: end, insert: document.text.create('') }] })
  await f.resource.flush()
  expect(badge()).toContain('1 issue')
  document.edit({ changes: [{ from: end - 1, to: end - 1, insert: document.text.create('}') }] })
  await f.resource.flush()
  expect(badge()).toContain('Valid')
})

it.each(['ab', ''])('renames links only once when typing through "%s"', async intermediate => {
  const commands = ['/dialogue change @s a', '/dialogue change @s ab']
  const f = await renderDialogue(
    JSON.stringify({
      'minecraft:npc_dialogue': {
        scenes: [{ scene_tag: 'a' }, { scene_tag: 'ab', on_open_commands: commands }]
      }
    })
  )
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  fireEvent.input(input, { target: { value: intermediate } })
  await f.resource.flush()
  flush()
  fireEvent.input(input, { target: { value: 'abc' } })
  fireEvent.blur(input)
  await f.resource.flush()
  const scenes = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes
  expect(scenes[0].scene_tag).toBe('abc')
  expect(scenes[1].on_open_commands).toEqual(['/dialogue change @s abc', '/dialogue change @s ab'])
})

it('preserves links to a surviving duplicate scene when deleting the other', async () => {
  const commands = ['/dialogue change @s shop']
  const f = await renderDialogue(
    JSON.stringify({
      'minecraft:npc_dialogue': {
        scenes: [{ scene_tag: 'shop' }, { scene_tag: 'shop', on_open_commands: commands }]
      }
    })
  )
  await f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
    { scene_tag: 'shop', on_open_commands: commands }
  ])
})

it('keeps comments on existing scenes when duplicating, deleting and adding scenes', async () => {
  const f = await renderDialogue(
    source.replace('"Guide"', '/* first */ "Guide"').replace('"Goodbye"', '/* second */ "Goodbye"')
  )
  const actions = f.adapter.handle()!.capabilities!.dialogue!
  const tags = () =>
    JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes.map(
      (scene: { scene_tag: string }) => scene.scene_tag
    )
  await actions.duplicateScene!()
  await f.resource.flush()
  flush()
  expect(tags()).toEqual(['first', 'first_copy', 'second'])
  await actions.deleteScene!()
  await f.resource.flush()
  flush()
  expect(tags()).toEqual(['first', 'second'])
  await actions.addScene!()
  await f.resource.flush()
  expect(tags()).toEqual(['first', 'second', 'scene_3'])
  expect(f.resource.source.value).toContain('/* first */ "Guide"')
  expect(f.resource.source.value).toContain('/* second */ "Goodbye"')
})

it('removes links to the last scene with a tag and preserves other commands', async () => {
  const f = await renderDialogue(
    JSON.stringify({
      'minecraft:npc_dialogue': {
        scenes: [
          { scene_tag: 'shop' },
          {
            scene_tag: 'home',
            on_open_commands: ['/dialogue change @s shop'],
            buttons: [{ name: 'Go', commands: ['/say hello', '/dialogue change @s shop'] }]
          }
        ]
      }
    })
  )
  await f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
    { scene_tag: 'home', buttons: [{ name: 'Go', commands: ['/say hello'] }] }
  ])
})

it('retains comments on existing choices when appending one', async () => {
  const f = await renderDialogue(source.replace('"Next"', '/* choice */ "Next"'))
  fireEvent.click(f.view.getByRole('button', { name: 'Add choice' }))
  await f.resource.flush()
  expect(f.resource.source.value).toContain('/* choice */ "Next"')
  expect(
    JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes[0]
      .buttons
  ).toHaveLength(2)
})

it('renames valid commands without overwriting neighbors of malformed entries', async () => {
  const commands = [null, '/say hi', '/dialogue change @e first']
  const f = await renderDialogue(
    JSON.stringify({
      'minecraft:npc_dialogue': { scenes: [{ scene_tag: 'first', on_open_commands: commands }] }
    })
  )
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  fireEvent.input(input, { target: { value: 'renamed' } })
  fireEvent.blur(input)
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].on_open_commands
  ).toEqual([null, '/say hi', '/dialogue change @e renamed'])
})

it('keeps a focused tag draft while a pending name edit settles and flushes before save', async () => {
  const f = await renderDialogue(source)
  fireEvent.input(f.view.getByRole('textbox', { name: 'NPC name' }), {
    target: { value: 'Speaker' }
  })
  const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
  input.focus()
  fireEvent.input(input, { target: { value: 'renamed' } })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(input.value).toBe('renamed')
  const handle = f.adapter.handle()!
  expect(handle.hasPendingEdits?.()).toBe(true)
  await handle.flush?.()
  await f.resource.save()
  expect(JSON.parse(f.saved())['minecraft:npc_dialogue'].scenes[0]).toMatchObject({
    scene_tag: 'renamed',
    npc_name: 'Speaker'
  })
})

it('removes only the selected choice when two choices differ only in comments', async () => {
  const text =
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":/* A */"Yes"},{"name":/* B */"Yes"}]}]}}'
  const f = await renderDialogue(text)
  fireEvent.click(f.view.getAllByRole('button', { name: 'Remove choice' })[1]!)
  await f.resource.flush()
  expect(f.resource.source.value).toContain('/* A */')
  expect(f.resource.source.value).not.toContain('/* B */')
})

it('moves rich choice comments with the choice', async () => {
  const text =
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Yes"},{"name":{"rawtext":[{"text":/* B */"No"}]}}]}]}}'
  const f = await renderDialogue(text)
  fireEvent.click(f.view.getAllByRole('button', { name: 'Move choice up' })[1]!)
  await f.resource.flush()
  expect(f.resource.source.value).toContain(
    '[{"name":{"rawtext":[{"text":/* B */"No"}]}},{"name":"Yes"}]'
  )
})

it('commits a focused scene tag before the session retires', async () => {
  const f = await renderDialogue(source)
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'renamed' } })
  flush()
  f.selectSession(null)
  flush()
  await settledTick()
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
    'renamed'
  )
})

it('preserves typing while the previous tag submission is still queued', async () => {
  const f = await renderDialogue(source)
  const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  input.focus()
  fireEvent.input(input, { target: { value: 'new' } })
  flush()
  const handle = f.adapter.handle()!
  const submitted = handle.flush!()
  fireEvent.input(input, { target: { value: 'newer' } })
  flush()
  pending.resolve()
  await blocked
  await submitted
  await f.resource.flush()
  flush()
  await settledTick()
  expect(input.value).toBe('newer')
  expect(handle.hasPendingEdits!()).toBe(true)
  await handle.flush!()
  await f.resource.save()
  expect(JSON.parse(f.saved())['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe('newer')
})

it('preserves comments between nonadjacent links when deleting a scene', async () => {
  const text =
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first"},{"scene_tag":"second","on_open_commands":["/dialogue change @s first","/say hi" /* KEEP */,"/dialogue change @s first","/say end"]}]}}'
  const f = await renderDialogue(text)
  await f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  await f.resource.flush()
  expect(f.resource.source.value).toContain('"/say hi" /* KEEP */')
  expect(
    JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes[0]
      .on_open_commands
  ).toEqual(['/say hi', '/say end'])
})

it.each(['save', 'retire'])(
  'never applies a deleted scene draft to its successor on %s',
  async mode => {
    const successor = { scene_tag: 'second', on_open_commands: ['/dialogue change @s second'] }
    const f = await renderDialogue(
      JSON.stringify({
        'minecraft:npc_dialogue': { scenes: [{ scene_tag: 'first' }, successor] }
      })
    )
    const input = f.view.getByRole('textbox', { name: 'Scene tag' })
    input.focus()
    fireEvent.input(input, { target: { value: 'renamed' } })
    flush()
    const handle = f.adapter.handle()!
    if (mode === 'retire') fireEvent.blur(input)
    const deletion = handle.capabilities!.dialogue!.deleteScene!()
    if (mode === 'retire') f.selectSession(null)
    else {
      await deletion
      await handle.flush!()
    }
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
      successor
    ])
  }
)

it('duplicates the scene with its focused tag draft', async () => {
  const f = await renderDialogue(source)
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'renamed' } })
  flush()
  await f.adapter.handle()!.capabilities!.dialogue!.duplicateScene!()
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes.map(
      (scene: { scene_tag: string }) => scene.scene_tag
    )
  ).toEqual(['renamed', 'renamed_copy', 'second'])
})

it.each([
  [1, 'B'],
  [2, 'A']
] as const)(
  'removes command %s without losing the other identical row’s comment',
  async (index, kept) => {
    const text =
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say hi" /* A */, "/say hi" /* B */, "/say bye"]}]}]}}'
    const f = await renderDialogue(text)
    fireEvent.click(f.view.getByRole('button', { name: 'Remove command ' + index }))
    await f.resource.flush()
    expect(f.resource.source.value).toContain('"/say hi" /* ' + kept + ' */')
    expect(
      JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes[0]
        .buttons[0].commands
    ).toEqual(['/say hi', '/say bye'])
  }
)

it('does not retarget a tag typed while deletion is queued', async () => {
  const f = await renderDialogue(source)
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const handle = f.adapter.handle()!
  const deletion = handle.capabilities!.dialogue!.deleteScene!()
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  const submitted = handle.flush!()
  pending.resolve()
  await blocked
  await deletion
  await submitted
  await f.resource.flush()
  flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
    { scene_tag: 'second', text: 'Goodbye' }
  ])
  expect((input as HTMLInputElement).value).toBe('second')
})

it('does not apply the draft of an undone duplicate to the following scene', async () => {
  const f = await renderDialogue(source)
  const handle = f.adapter.handle()!
  await handle.capabilities!.dialogue!.duplicateScene!()
  await f.resource.flush()
  flush()
  fireEvent.input(f.view.getByRole('textbox', { name: 'Scene tag' }), {
    target: { value: 'draft' }
  })
  flush()
  await handle.undo!()
  flush()
  await handle.flush!()
  await f.resource.flush()
  expect(f.resource.source.value).toBe(source)
})

it('keeps the draft if deleting a scene fails', async () => {
  const f = await renderDialogue(
    JSON.stringify({
      'minecraft:npc_dialogue': {
        scenes: [
          { scene_tag: 'first' },
          { scene_tag: 'second', on_open_commands: [null, '/dialogue change @s first', '/say hey'] }
        ]
      }
    })
  )
  const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  await f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  await expect(f.resource.flush()).rejects.toThrow('Fix non-string commands')
  flush()
  expect(input.value).toBe('draft')
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toHaveLength(2)
})

it('preserves the original default choice comment when adding and removing another', async () => {
  const text =
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":/* KEEP */"New choice","commands":[]}]}]}}'
  const f = await renderDialogue(text)
  fireEvent.click(f.view.getByRole('button', { name: 'Add choice' }))
  await f.resource.flush()
  flush()
  fireEvent.click(f.view.getAllByRole('button', { name: 'Remove choice' })[1]!)
  await f.resource.flush()
  expect(f.resource.source.value).toContain('/* KEEP */')
})

it('keeps the surviving row comment when clearing an identical command on blur', async () => {
  const text =
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say hi" /* A */, "/say hi" /* B */, "/say bye"]}]}]}}'
  const f = await renderDialogue(text)
  const input = f.view.getByRole('textbox', { name: 'Command 1' })
  fireEvent.input(input, { target: { value: '' } })
  fireEvent.blur(input)
  await f.resource.flush()
  expect(f.resource.source.value).toContain('"/say hi" /* B */')
})

it.each([
  ['addScene', true],
  ['addScene', false],
  ['duplicateScene', true],
  ['duplicateScene', false]
] as const)(
  'keeps the original tag edit while %s is queued (submit early %s)',
  async (action, early) => {
    const f = await renderDialogue(source)
    const pending = Promise.withResolvers<void>()
    const blocked = f.resource.transform(async source => {
      await pending.promise
      return source
    })
    const handle = f.adapter.handle()!
    const adding = handle.capabilities!.dialogue![action]!()
    fireEvent.input(f.view.getByRole('textbox', { name: 'Scene tag' }), {
      target: { value: 'draft' }
    })
    flush()
    const submitted = early ? handle.flush!() : null
    pending.resolve()
    await blocked
    await adding
    flush()
    await (submitted ?? handle.flush!())
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
      'draft'
    )
  }
)

it.each(['second', 'first', 'identical'])(
  'follows the draft owner after undoing a scene reorder (neighbor %s)',
  async neighbor => {
    const document = JSON.parse(source)
    const scenes = document['minecraft:npc_dialogue'].scenes
    scenes[1].scene_tag = neighbor
    if (neighbor === 'identical') scenes[1] = scenes[0]
    const f = await renderDialogue(
      JSON.stringify(document).replace('"Guide"', '/* moved */"Guide"')
    )
    const row = f.view.getAllByRole('option', { name: /first/ })[0]!
    row.focus()
    fireEvent.keyDown(row, { key: ' ' })
    fireEvent.keyDown(row, { key: 'ArrowDown' })
    flush()
    await settledTick()
    fireEvent.keyDown(row, { key: ' ' })
    await f.resource.flush()
    flush()
    await settledTick()
    expect(
      JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes[1]
    ).toEqual(scenes[0])
    const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
    expect(input.value).toBe('first')
    fireEvent.input(input, { target: { value: 'draft' } })
    flush()
    const handle = f.adapter.handle()!
    await handle.undo!()
    flush()
    await handle.flush!()
    await f.resource.flush()
    expect(
      JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes
    ).toEqual([{ ...scenes[0], scene_tag: 'draft' }, scenes[1]])
  }
)

it.each(['placeholder', 'insert'] as const)(
  'preserves identical command comments around a new row (%s)',
  async mode => {
    const text =
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say hi" /* A */, "/say hi" /* B */, "/say bye"]}]}]}}'
    const f = await renderDialogue(text)
    const first = f.view.getByRole('textbox', { name: 'Command 1' })
    if (mode === 'placeholder') {
      fireEvent.click(f.view.getAllByRole('button', { name: 'Add command' })[0]!)
      flush()
      fireEvent.input(first, { target: { value: '' } })
      fireEvent.blur(first)
    } else {
      fireEvent.keyDown(first, { key: 'Enter' })
      flush()
      const second = f.view.getByRole('textbox', { name: 'Command 2' })
      fireEvent.input(second, { target: { value: '/say hi' } })
      fireEvent.blur(second)
      await f.resource.flush()
      flush()
      fireEvent.click(f.view.getByRole('button', { name: 'Remove command 2' }))
    }
    await f.resource.flush()
    expect(f.resource.source.value).toContain('"/say hi" /* B */')
    if (mode === 'insert') expect(f.resource.source.value).toContain('"/say hi" /* A */')
  }
)

it.each([
  ['new', true],
  ['new', false],
  ['second', true],
  ['second', false]
] as const)(
  'saves the visible draft after undoing a rename to %s (continued typing %s)',
  async (tag, continued) => {
    const f = await renderDialogue(source)
    const handle = f.adapter.handle()!
    const input = f.view.getByRole('textbox', { name: 'Scene tag' })
    fireEvent.input(input, { target: { value: tag } })
    flush()
    await handle.flush!()
    await f.resource.flush()
    flush()
    fireEvent.input(input, { target: { value: 'dra' } })
    flush()
    await handle.undo!()
    flush()
    if (continued) fireEvent.input(input, { target: { value: 'draft' } })
    flush()
    await handle.flush!()
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
      continued ? 'draft' : 'dra'
    )
  }
)

it('moves the command comment with its row before deleting the neighbor', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say a" /* A */, "/say b" /* B */, "/say bye"]}]}]}}'
  )
  fireEvent.keyDown(f.view.getByRole('textbox', { name: 'Command 1' }), {
    key: 'ArrowDown',
    altKey: true
  })
  await f.resource.flush()
  flush()
  fireEvent.click(f.view.getByRole('button', { name: 'Remove command 2' }))
  await f.resource.flush()
  expect(f.resource.source.value).toContain('"/say b" /* B */')
})

it('removes the first two identical commands before their queued edits settle', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say hi" /* A */, "/say hi" /* B */, "/say hi" /* C */, "/say bye"]}]}]}}'
  )
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  for (let i = 0; i < 2; i++) {
    fireEvent.click(f.view.getByRole('button', { name: 'Remove command 1' }))
    flush()
  }
  pending.resolve()
  await blocked
  await f.resource.flush()
  expect(f.resource.source.value).toContain('"/say hi" /* C */')
  expect(f.resource.source.value).not.toContain('/* B */')
})

it('keeps the selected duplicate as draft owner while an NPC edit is queued', async () => {
  const text =
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","npc_name":"A"},{"scene_tag":"first","npc_name":"A"}]}}'
  const f = await renderDialogue(text)
  fireEvent.input(f.view.getByRole('textbox', { name: 'NPC name' }), { target: { value: 'B' } })
  fireEvent.input(f.view.getByRole('textbox', { name: 'Scene tag' }), {
    target: { value: 'draft' }
  })
  flush()
  await f.adapter.handle()!.flush!()
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
    { scene_tag: 'draft', npc_name: 'B' },
    { scene_tag: 'first', npc_name: 'A' }
  ])
})

it('preserves a queued draft when the next automatic scene tag is already in use', async () => {
  const f = await renderDialogue(source.replaceAll('first', 'scene_3'))
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const handle = f.adapter.handle()!
  const add = handle.capabilities!.dialogue!.addScene!()
  fireEvent.input(f.view.getByRole('textbox', { name: 'Scene tag' }), {
    target: { value: 'draft' }
  })
  flush()
  pending.resolve()
  await blocked
  await add
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
    'draft'
  )
})

it('preserves a line comment after the comma of a surviving command', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say a", // Keep a\n "/say b"]}]}]}}'
  )
  fireEvent.click(f.view.getByRole('button', { name: 'Remove command 2' }))
  await f.resource.flush()
  expect(f.resource.source.value).toContain('// Keep a')
  expect(
    JSON.parse(blankJsoncComments(f.resource.source.value))['minecraft:npc_dialogue'].scenes[0]
      .buttons[0].commands
  ).toEqual(['/say a'])
})

it.each(['deleteScene', 'duplicateScene'] as const)(
  'keeps draft ownership when selection changes during a queued %s',
  async action => {
    const f = await renderDialogue(source)
    const pending = Promise.withResolvers<void>()
    const blocked = f.resource.transform(async source => {
      await pending.promise
      return source
    })
    const handle = f.adapter.handle()!
    const editing = handle.capabilities!.dialogue![action]!()
    const selectSecond = () => {
      fireEvent.click(f.view.getByRole('option', { name: /second/ }))
      flush()
    }
    if (action === 'duplicateScene') selectSecond()
    const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
    const initial = input.value
    fireEvent.input(input, { target: { value: 'draft' } })
    flush()
    fireEvent.blur(input)
    if (action === 'deleteScene') selectSecond()
    pending.resolve()
    await blocked
    await editing
    await f.resource.flush()
    const scenes = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes
    if (action === 'deleteScene') {
      expect(initial).toBe('first')
      expect(scenes).toEqual([{ scene_tag: 'second', text: 'Goodbye' }])
    } else {
      expect(initial).toBe('second')
      expect(scenes[1].scene_tag).toBe('first_copy')
      expect(scenes[2].scene_tag).toBe('draft')
      expect(scenes[0].buttons[0].commands).toEqual(['/dialogue change @e draft'])
    }
  }
)

it.each(['addScene', 'deleteScene'] as const)(
  'keeps a surviving scene draft on undo of %s',
  async action => {
    const f = await renderDialogue(source)
    const handle = f.adapter.handle()!
    await handle.capabilities!.dialogue![action]!()
    await f.resource.flush()
    flush()
    if (action === 'addScene') {
      fireEvent.click(f.view.getByRole('option', { name: /second/ }))
      flush()
    }
    const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
    expect(input.value).toBe('second')
    fireEvent.input(input, { target: { value: 'draft' } })
    flush()
    await handle.undo!()
    flush()
    await handle.flush!()
    await f.resource.flush()
    const scenes = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes
    expect(scenes[1].scene_tag).toBe('draft')
    expect(scenes[0].buttons[0].commands).toEqual(['/dialogue change @e draft'])
  }
)

it('moves identical commands with their comments only in the edited list', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say a" /* A */, "/say a" /* B */]}],"on_close_commands":["/say x" /* X */, "/say y" /* Y */]}]}}'
  )
  fireEvent.keyDown(f.view.getByRole('textbox', { name: 'Command 1' }), {
    key: 'ArrowDown',
    altKey: true
  })
  await f.resource.flush()
  flush()
  fireEvent.input(f.view.getByRole('textbox', { name: 'NPC name' }), { target: { value: 'NPC' } })
  await f.resource.flush()
  flush()
  fireEvent.click(f.view.getByRole('button', { name: 'Remove command 2' }))
  await f.resource.flush()
  expect(f.resource.source.value).toContain('"/say a" /* B */')
  expect(f.resource.source.value).toContain('"/say x" /* X */, "/say y" /* Y */')
})

it('retires a queued draft with the deleted scene even after unmount', async () => {
  const f = await renderDialogue(source)
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  const deletion = f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  f.selectSession(null)
  flush()
  f.view.unmount()
  pending.resolve()
  await blocked
  await deletion
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
    { scene_tag: 'second', text: 'Goodbye' }
  ])
})

it('keeps trailing comments with choices when moving then deleting one', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Yes"} /* A */,{"name":"No"} /* B */]}]}}'
  )
  fireEvent.click(f.view.getAllByRole('button', { name: 'Move choice up' })[1]!)
  await f.resource.flush()
  flush()
  fireEvent.click(f.view.getAllByRole('button', { name: 'Remove choice' })[0]!)
  await f.resource.flush()
  expect(f.resource.source.value).toContain('{"name":"Yes"} /* A */')
  expect(f.resource.source.value).not.toContain('/* B */')
})

it('keeps trailing comments with scenes when moving then deleting one', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first"} /* A */,{"scene_tag":"second"} /* B */]}}'
  )
  const row = f.view.getByRole('option', { name: /first/ })
  row.focus()
  fireEvent.keyDown(row, { key: ' ' })
  fireEvent.keyDown(row, { key: 'ArrowDown' })
  flush()
  await settledTick()
  fireEvent.keyDown(row, { key: ' ' })
  await f.resource.flush()
  flush()
  await settledTick()
  await f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  await f.resource.flush()
  expect(f.resource.source.value).toContain('{"scene_tag":"second"} /* B */')
  expect(f.resource.source.value).not.toContain('/* A */')
})

it('does not rename the survivor when an external reload removes the edited scene', async () => {
  const f = await renderDialogue(source)
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  await f.resource.flush()
  flush()
  await settledTick()
  const changed = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [
        { scene_tag: 'second', text: 'Goodbye', on_open_commands: ['/dialogue change @s second'] }
      ]
    }
  })
  const status = await f.resource.applyExternal(changed)
  await f.resource.flush()
  flush()
  await settledTick()
  fireEvent.blur(input)
  await f.adapter.handle()!.flush?.()
  await f.resource.flush()
  expect(status === 'conflict' || f.resource.source.value === changed).toBe(true)
})
it('keeps a renamed link when removal of its neighbor is queued', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","on_open_commands":["/say a","/dialogue change @s first"]}]}}'
  )
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'renamed' } })
  flush()
  await f.resource.flush()
  flush()
  await settledTick()
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  fireEvent.blur(input)
  flush()
  fireEvent.click(f.view.getByRole('button', { name: 'Remove on open command 1' }))
  flush()
  pending.resolve()
  await blocked
  await f.resource.flush()
  expect(f.resource.source.value).toContain('/dialogue change @s renamed')
})
it('drops the removed scene draft when undoing a raw source insertion', async () => {
  const f = await renderDialogue(source)
  const data = JSON.parse(source)
  data['minecraft:npc_dialogue'].scenes.unshift({ scene_tag: 'inserted' })
  await f.resource.commitSource(JSON.stringify(data))
  await f.resource.flush()
  flush()
  await settledTick()
  const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
  expect(input.value).toBe('inserted')
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  await f.resource.flush()
  flush()
  await settledTick()
  await f.adapter.handle()!.undo!()
  flush()
  await settledTick()
  fireEvent.blur(input)
  await f.adapter.handle()!.flush?.()
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
    'first'
  )
})

it.each(['scene', 'choice'] as const)(
  'keeps the following comment after duplicating and deleting a %s',
  async mode => {
    const f = await renderDialogue(
      mode === 'scene'
        ? '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first"},\n// next scene\n{"scene_tag":"second"}]}}'
        : '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"first"},\n// next choice\n{"name":"second"}]}]}}'
    )
    const actions = f.adapter.handle()!.capabilities!.dialogue!
    if (mode === 'scene') await actions.duplicateScene!()
    else fireEvent.click(f.view.getAllByRole('button', { name: 'Duplicate choice' })[0]!)
    await f.resource.flush()
    flush()
    await settledTick()
    if (mode === 'scene') await actions.deleteScene!()
    else fireEvent.click(f.view.getAllByRole('button', { name: 'Remove choice' })[1]!)
    await f.resource.flush()
    expect(f.resource.source.value).toContain('// next ' + mode)
  }
)
it.each(['scene', 'choice'] as const)(
  'keeps the preceding comment after adding and removing a %s',
  async mode => {
    const f = await renderDialogue(
      mode === 'scene'
        ? '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first"} /* KEEP */]}}'
        : '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"first"} /* KEEP */]}]}}'
    )
    const actions = f.adapter.handle()!.capabilities!.dialogue!
    if (mode === 'scene') await actions.addScene!()
    else fireEvent.click(f.view.getByRole('button', { name: 'Add choice' }))
    await f.resource.flush()
    flush()
    await settledTick()
    if (mode === 'scene') await actions.deleteScene!()
    else fireEvent.click(f.view.getAllByRole('button', { name: 'Remove choice' })[1]!)
    await f.resource.flush()
    expect(f.resource.source.value).toContain('/* KEEP */')
  }
)
it('raw source undo after reversing two scenes does not rename the wrong scene', async () => {
  const f = await renderDialogue(source)
  const data = JSON.parse(source)
  data['minecraft:npc_dialogue'].scenes.reverse()
  await f.resource.commitSource(JSON.stringify(data))
  await f.resource.flush()
  flush()
  await settledTick()
  const input = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
  expect(input.value).toBe('second')
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  await f.resource.flush()
  flush()
  await settledTick()
  await f.adapter.handle()!.undo!()
  flush()
  await settledTick()
  fireEvent.blur(input)
  await f.adapter.handle()!.flush?.()
  await f.resource.flush()
  expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
    'first'
  )
})
it.each(['duplicate', 'queued', 'immediate'])('reload before blur - %s', async mode => {
  const f = await renderDialogue(
    mode === 'duplicate' ? source.replaceAll('first', 'second') : source
  )
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  await f.resource.flush()
  flush()
  await settledTick()
  const changed = JSON.stringify({
    'minecraft:npc_dialogue': {
      scenes: [
        { scene_tag: 'second', text: 'Goodbye', on_open_commands: ['/dialogue change @s second'] }
      ]
    }
  })
  const pending = Promise.withResolvers<void>()
  const blocked =
    mode === 'queued'
      ? f.resource.transform(async source => {
          await pending.promise
          return source
        })
      : null
  const applying = f.resource.applyExternal(changed)
  if (mode === 'duplicate') {
    await applying
    await f.resource.flush()
    flush()
    await settledTick()
  }
  fireEvent.blur(input)
  pending.resolve()
  await blocked
  const status = await applying
  await f.adapter.handle()!.flush?.()
  await f.resource.flush()
  if (status !== 'conflict') expect(f.resource.source.value).toBe(changed)
})
it.each(['open', 'button', 'trailing'])(
  'keeps a renamed link when removal of two neighbors is queued in %s',
  async kind => {
    const commands = [
      '/say a',
      '/say b',
      kind === 'trailing' ? '/dialogue change @s first  ' : '/dialogue change @s first'
    ]
    const action =
      kind === 'button' ? { buttons: [{ name: 'Go', commands }] } : { on_open_commands: commands }
    const f = await renderDialogue(
      JSON.stringify({ 'minecraft:npc_dialogue': { scenes: [{ scene_tag: 'first', ...action }] } })
    )
    const input = f.view.getByRole('textbox', { name: 'Scene tag' })
    input.focus()
    fireEvent.input(input, { target: { value: 'renamed' } })
    flush()
    await f.resource.flush()
    flush()
    await settledTick()
    const pending = Promise.withResolvers<void>()
    const blocked = f.resource.transform(async source => {
      await pending.promise
      return source
    })
    fireEvent.blur(input)
    flush()
    for (let i = 0; i < 2; i++) {
      fireEvent.click(
        f.view.getByRole('button', {
          name: kind === 'button' ? 'Remove command 1' : 'Remove on open command 1'
        })
      )
      flush()
    }
    pending.resolve()
    await blocked
    await f.resource.flush()
    expect(f.resource.source.value).toContain('/dialogue change @s renamed')
  }
)
it('actually saves an edit to a row after queued removal of its predecessor', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say a","/say b"]}]}]}}'
  )
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  fireEvent.click(f.view.getByRole('button', { name: 'Remove command 1' }))
  flush()
  const input = f.view.getByRole('textbox', { name: 'Command 1' }) as HTMLInputElement
  expect(input.value).toBe('/say b')
  fireEvent.input(input, { target: { value: '/say a' } })
  fireEvent.blur(input)
  flush()
  pending.resolve()
  await blocked
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].buttons[0].commands
  ).toEqual(['/say a'])
})

it.each(['enter', 'remove'])(
  'Escape keeps the accepted command after a queued %s',
  async action => {
    const f = await renderDialogue(
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Go","commands":["/say a","/say b"]}]}]}}'
    )
    const pending = Promise.withResolvers<void>()
    const blocked = f.resource.transform(async source => {
      await pending.promise
      return source
    })
    const field = (i: number) => f.view.getByRole('textbox', { name: 'Command ' + i })
    if (action === 'enter') {
      field(1).focus()
      fireEvent.input(field(1), { target: { value: '/say edited' } })
      fireEvent.keyDown(field(1), { key: 'Enter' })
    } else fireEvent.click(f.view.getByRole('button', { name: 'Remove command 1' }))
    flush()
    await settledTick()
    const draft = field(action === 'enter' ? 2 : 1)
    draft.focus()
    fireEvent.input(draft, { target: { value: '/say draft' } })
    flush()
    fireEvent.keyDown(draft, { key: 'Escape' })
    flush()
    pending.resolve()
    await blocked
    await f.resource.flush()
    expect(
      JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].buttons[0].commands
    ).toEqual(action === 'enter' ? ['/say edited', '/say b'] : ['/say b'])
  }
)

it('edits the surviving command after a queued scene deletion removes the preceding link', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","on_open_commands":["/say a"]},{"scene_tag":"second","on_open_commands":["/dialogue change @s first","/say b","/say c","/say d"]}]}}'
  )
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const deletion = f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
  fireEvent.click(f.view.getByRole('option', { name: /second/ }))
  flush()
  const input = await f.view.findByRole('textbox', { name: /on open command 2/i })
  fireEvent.input(input, { target: { value: '/say changed' } })
  fireEvent.blur(input)
  flush()
  pending.resolve()
  await blocked
  await deletion
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].on_open_commands
  ).toEqual(['/say changed', '/say c', '/say d'])
})

it('keeps a focused tag draft when another scene is reloaded', async () => {
  const f = await renderDialogue(source)
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'draft' } })
  flush()
  await f.resource.applyExternal(source.replace('Goodbye', 'Later'))
  await f.resource.flush()
  flush()
  await settledTick()
  fireEvent.blur(input)
  await f.resource.flush()
  const scenes = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes
  expect(scenes[0].scene_tag).toBe('draft')
  expect(scenes[1].text).toBe('Later')
})

it('preserves active command typing while an earlier rename settles', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","on_open_commands":["/dialogue change @s first","/say B"]}]}}'
  )
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'renamed' } })
  flush()
  fireEvent.blur(input)
  flush()
  const command = f.view.getByRole('textbox', { name: 'On open command 2' })
  command.focus()
  fireEvent.input(command, { target: { value: '/say edited B' } })
  flush()
  pending.resolve()
  await blocked
  await f.resource.flush()
  flush()
  await settledTick()
  fireEvent.blur(command)
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].on_open_commands
  ).toEqual(['/dialogue change @s renamed', '/say edited B'])
})

it.each([
  [false, false],
  [true, false],
  [true, true]
] as const)(
  'keeps a self-reference draft after a whitespace-only submission (rename %s, submitted %s)',
  async (rename, submit) => {
    const f = await renderDialogue(
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","on_open_commands":["/dialogue change @s first"]}]}}'
    )
    const pending = Promise.withResolvers<void>()
    const blocked = f.resource.transform(async source => {
      await pending.promise
      return source
    })
    if (rename) {
      const tag = f.view.getByRole('textbox', { name: 'Scene tag' })
      tag.focus()
      fireEvent.input(tag, { target: { value: 'renamed' } })
      flush()
      fireEvent.blur(tag)
      flush()
    }
    const field = f.view.getByRole('textbox', { name: 'On open command 1' })
    field.focus()
    fireEvent.input(field, { target: { value: '/dialogue change @s first ' } })
    flush()
    fireEvent.blur(field)
    flush()
    field.focus()
    fireEvent.input(field, { target: { value: '/dialogue change @s first @p' } })
    flush()
    if (submit) fireEvent.blur(field)
    pending.resolve()
    await blocked
    await f.resource.flush()
    flush()
    await settledTick()
    if (!submit) fireEvent.blur(field)
    await f.resource.flush()
    expect(
      JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].on_open_commands
    ).toEqual([rename ? '/dialogue change @s renamed @p' : '/dialogue change @s first @p'])
  }
)

it.each([
  ['Command', 'move'],
  ['On open command', 'move'],
  ['Command', 'move edited row'],
  ['On open command', 'move edited row'],
  ['Command', 'retarget'],
  ['On open command', 'retarget'],
  ['Command', 'label']
] as const)('keeps a self-reference draft in %s after a queued %s', async (name, action) => {
  const commands = [
    '/dialogue change @e first',
    '/dialogue change @e first',
    '/dialogue change @e first'
  ]
  const scene = {
    scene_tag: 'first',
    on_open_commands: commands,
    buttons: [{ name: 'Again', commands }]
  }
  const f = await renderDialogue(JSON.stringify({ 'minecraft:npc_dialogue': { scenes: [scene] } }))
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  function submit(label: string, value: string) {
    const field = f.view.getByRole('textbox', { name: label })
    field.focus()
    fireEvent.input(field, { target: { value } })
    flush()
    fireEvent.blur(field)
    flush()
  }
  submit('Scene tag', 'renamed')
  if (action === 'label') submit('Choice label', 'Again now')
  else if (action === 'retarget') submit(name + ' 2', '/dialogue change @e renamed')
  else {
    const other = f.view.getByRole('textbox', { name: name + ' 2' })
    other.focus()
    fireEvent.keyDown(other, { key: 'ArrowDown', altKey: true })
    flush()
    await settledTick()
  }
  const edited = action === 'move edited row' ? 3 : 1
  const field = f.view.getByRole('textbox', { name: name + ' ' + edited })
  field.focus()
  fireEvent.input(field, { target: { value: '/dialogue change @e first @p' } })
  flush()
  if (action === 'label') fireEvent.blur(field)
  pending.resolve()
  await blocked
  await f.resource.flush()
  flush()
  await settledTick()
  if (action !== 'label') fireEvent.blur(field)
  await f.resource.flush()
  const saved = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0]
  const expected = commands.map(() => '/dialogue change @e renamed')
  expected[edited - 1] += ' @p'
  expect(name === 'Command' ? saved.buttons[0].commands : saved.on_open_commands).toEqual(expected)
})

it.each([
  [
    'Command 1',
    '/dialogue change @e[name="Guide first NPC',
    '/dialogue change @e[name="Guide first NPC',
    'typing'
  ],
  [
    'Command 1',
    '/dialogue change @e[name="Guide first NPC"] first @a',
    '/dialogue change @e[name="Guide first NPC"] renamed @a',
    'typing'
  ],
  [
    'On open command 1',
    '/dialogue change @e[name="Guide first NPC"] first @a',
    '/dialogue change @e[name="Guide first NPC"] renamed @a',
    'submitted'
  ],
  [
    'Command 1',
    '/dialogue change @s first @a[name=Alex]',
    '/dialogue change @s renamed @a[name=Alex]',
    'selector'
  ],
  [
    'On open command 1',
    '/dialogue change @s first @a[name=Alex]',
    '/dialogue change @s renamed @a[name=Alex]',
    'selector'
  ],
  ['On open command 1', '/say edited', '/say edited', 'typing'],
  ['Command 1', '/dialogue change @s first  @a', '/dialogue change @s renamed  @a', 'typing'],
  [
    'On open command 1',
    '/dialogue change @s first @a',
    '/dialogue change @s renamed @a',
    'submitted'
  ],
  ['Command 1', '/dialogue change @s other', '/dialogue change @s other', 'typing'],
  ['Command 1', '/dialogue change @s first @p', '/dialogue change @s renamed @p', 'refocus'],
  [
    'On open command 1',
    '/dialogue change @s first @p',
    '/dialogue change @s renamed @p',
    'refocus'
  ],
  [
    'On open command 1',
    '/dialogue change @s first @p',
    '/dialogue change @s renamed @p',
    'multiple'
  ],
  ['Command 1', '/dialogue change @s first @p', '/dialogue change @s renamed @p', 'multiple'],
  [
    'On open command 1',
    '/dialogue change @s first @p',
    '/dialogue change @s renamed @p',
    'trailing'
  ],
  ['On open command 1', '/dialogue change @s first @p', '/dialogue change @s renamed @p', 'move'],
  ['Command 1', '/dialogue change @s first @p', '/dialogue change @s renamed @p', 'move']
] as const)(
  'preserves a self-reference draft in %s during a rename (%s, %s, %s)',
  async (name, draft, expected, phase) => {
    const commands = ['/dialogue change @s first']
    if (phase === 'move') commands.push('/say next')
    const sceneData = {
      scene_tag: 'first',
      on_open_commands: commands,
      buttons: [{ name: 'Again', commands }]
    }
    const f = await renderDialogue(
      JSON.stringify({ 'minecraft:npc_dialogue': { scenes: [sceneData] } })
    )
    const pending = Promise.withResolvers<void>()
    const blocked = f.resource.transform(async source => {
      await pending.promise
      return source
    })
    const input = f.view.getByRole('textbox', { name: 'Scene tag' })
    input.focus()
    fireEvent.input(input, { target: { value: 'renamed' } })
    flush()
    fireEvent.blur(input)
    flush()
    const command = f.view.getByRole('textbox', { name })
    const earlier =
      phase === 'selector'
        ? ['@a[name=']
        : phase === 'multiple'
          ? ['@a', '@r']
          : phase === 'trailing'
            ? ['@a ']
            : phase === 'refocus'
              ? ['@a']
              : []
    for (const selector of earlier) {
      command.focus()
      fireEvent.input(command, { target: { value: '/dialogue change @s first ' + selector } })
      flush()
      fireEvent.blur(command)
      flush()
    }
    command.focus()
    fireEvent.input(command, { target: { value: draft } })
    flush()
    if (phase === 'move') fireEvent.keyDown(command, { key: 'ArrowDown', altKey: true })
    if (phase === 'submitted') fireEvent.blur(command)
    pending.resolve()
    await blocked
    await f.resource.flush()
    flush()
    await settledTick()
    if (phase !== 'submitted' && phase !== 'move') fireEvent.blur(command)
    await f.resource.flush()
    const scene = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0]
    expect(name === 'Command 1' ? scene.buttons[0].commands : scene.on_open_commands).toEqual(
      phase === 'move' ? ['/say next', expected] : [expected]
    )
    expect(f.view.queryByText('An unsaved draft no longer matches a row in this file.')).toBeNull()
  }
)

it.each([false, true])(
  'keeps an explicit queued target while undoing a raw target edit (neighbor %s)',
  async neighbor => {
    const f = await renderDialogue(source.replace('second"]', 'second","/say next"]'))
    const field = f.view.getByRole('textbox', { name: 'Command 1' })
    field.focus()
    fireEvent.input(field, { target: { value: '/dialogue change @e first' } })
    flush()
    fireEvent.blur(field)
    await f.resource.flush()
    flush()
    await settledTick()
    const undo = f.resource.undo()
    if (neighbor) {
      const other = f.view.getByRole('textbox', { name: 'Command 2' })
      fireEvent.input(other, { target: { value: '/say edited' } })
      flush()
      fireEvent.blur(other)
      flush()
    }
    fireEvent.input(field, { target: { value: '/dialogue change @e first @p' } })
    flush()
    fireEvent.blur(field)
    await undo
    await f.resource.flush()
    expect(
      JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].buttons[0].commands
    ).toEqual(['/dialogue change @e first @p', neighbor ? '/say edited' : '/say next'])
  }
)

it.each([false, true])('preserves rich component comments during removal (move %s)', async move => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","text":{"rawtext":[{"text":/* KEEP */"A"},{"text":/* REMOVE */"' +
      (move ? 'B' : 'A') +
      '"}]}}]}}'
  )
  if (move) {
    fireEvent.click(f.view.getByRole('button', { name: 'Move component 2 up' }))
    await f.resource.flush()
    flush()
    await settledTick()
  }
  fireEvent.click(
    f.view.getByRole('button', { name: move ? 'Remove component 1' : 'Remove component 2' })
  )
  await f.resource.flush()
  expect(f.resource.source.value).toContain('/* KEEP */')
  expect(f.resource.source.value).not.toContain('/* REMOVE */')
})
it.each(['delete', 'undo', 'reload'])(
  'does not apply command drafts to the successor after %s',
  async mode => {
    const scene = (scene_tag: string) => ({
      scene_tag,
      on_open_commands: ['/say same', '/say ' + scene_tag]
    })
    const document = (...names: string[]) =>
      JSON.stringify({ 'minecraft:npc_dialogue': { scenes: names.map(scene) } })
    const both = document('first', 'second')
    const survivor = document('second')
    const f = await renderDialogue(mode === 'undo' ? survivor : both)
    if (mode === 'undo') {
      await f.resource.commitSource(both)
      await f.resource.flush()
      flush()
      await settledTick()
    }
    const command = f.view.getByRole('textbox', { name: 'On open command 1' })
    command.focus()
    fireEvent.input(command, { target: { value: '/say edited' } })
    flush()
    if (mode === 'delete') await f.adapter.handle()!.capabilities!.dialogue!.deleteScene!()
    else if (mode === 'undo') await f.adapter.handle()!.undo!()
    else await f.resource.applyExternal(survivor)
    await f.resource.flush()
    flush()
    await settledTick()
    fireEvent.blur(command)
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes).toEqual([
      scene('second')
    ])
  }
)
it.each(['append', 'remove'])(
  'keeps an active tag during external %s of another scene',
  async mode => {
    const f = await renderDialogue(source)
    const input = f.view.getByRole('textbox', { name: 'Scene tag' })
    input.focus()
    fireEvent.input(input, { target: { value: 'draft' } })
    flush()
    const document = JSON.parse(source)
    const scenes = document['minecraft:npc_dialogue'].scenes
    if (mode === 'append') scenes.push({ scene_tag: 'third' })
    else scenes.pop()
    await f.resource.applyExternal(JSON.stringify(document))
    await f.resource.flush()
    flush()
    await settledTick()
    fireEvent.blur(input)
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].scene_tag).toBe(
      'draft'
    )
  }
)
it.each(['string', 'object', 'move'])(
  'preserves translation arguments with their comments (%s)',
  async kind => {
    const part = (name: string) =>
      kind === 'string' ? JSON.stringify(name) : JSON.stringify({ text: name })
    const args =
      part('Alex') + ' /* KEEP */, ' + part(kind === 'move' ? 'Bob' : 'Alex') + ' /* REMOVE */'
    const f = await renderDialogue(
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","text":{"rawtext":[{"translate":"key","with":[' +
        args +
        ']}]}}]}}'
    )
    if (kind === 'move') {
      fireEvent.click(f.view.getByRole('button', { name: 'Move component 2 up' }))
      await f.resource.flush()
      flush()
      await settledTick()
    }
    fireEvent.click(
      f.view
        .getAllByRole('button', {
          name: kind === 'move' ? 'Remove component 1' : 'Remove component 2'
        })
        .at(-1)!
    )
    await f.resource.flush()
    expect(f.resource.source.value).toContain('/* KEEP */')
    expect(f.resource.source.value).not.toContain('/* REMOVE */')
  }
)
it('preserves a newly added command while an earlier rename settles', async () => {
  const f = await renderDialogue(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","on_open_commands":["/dialogue change @s first"]}]}}'
  )
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const input = f.view.getByRole('textbox', { name: 'Scene tag' })
  input.focus()
  fireEvent.input(input, { target: { value: 'renamed' } })
  flush()
  fireEvent.blur(input)
  flush()
  fireEvent.click(f.view.getAllByRole('button', { name: 'Add command' }).at(-1)!)
  flush()
  const command = f.view.getByRole('textbox', { name: 'On open command 2' })
  command.focus()
  fireEvent.input(command, { target: { value: '/say new' } })
  flush()
  pending.resolve()
  await blocked
  await f.resource.flush()
  flush()
  await settledTick()
  fireEvent.blur(command)
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].on_open_commands
  ).toEqual(['/dialogue change @s renamed', '/say new'])
})
it('deletes the selected scene after a queued duplication inserts a sibling', async () => {
  const f = await renderDialogue(source)
  const pending = Promise.withResolvers<void>()
  const blocked = f.resource.transform(async source => {
    await pending.promise
    return source
  })
  const commands = f.adapter.handle()!.capabilities!.dialogue!
  const duplicate = commands.duplicateScene!()
  fireEvent.click(f.view.getByRole('option', { name: /second/ }))
  flush()
  const remove = commands.deleteScene!()
  pending.resolve()
  await Promise.all([blocked, duplicate, remove])
  await f.resource.flush()
  const scenes = JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes
  expect(scenes.map((scene: { scene_tag: string }) => scene.scene_tag)).toEqual([
    'first',
    'first_copy'
  ])
})

it.each(['Scene tag', 'On open command 1', 'Command 1'])(
  'warns when an external replacement retires a %s draft',
  async name => {
    const f = await renderDialogue(
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","on_open_commands":["/say hello"],"buttons":[{"name":"old","commands":["/say hello"]}]}]}}'
    )
    const field = f.view.getByRole('textbox', { name })
    field.focus()
    fireEvent.input(field, { target: { value: 'draft' } })
    flush()
    await f.resource.applyExternal(
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"second","on_open_commands":["/say hello"]}]}}'
    )
    await f.resource.flush()
    flush()
    await settledTick()
    expect(f.view.getByText('An unsaved draft no longer matches a row in this file.')).toBeTruthy()
  }
)

it('cancelled studio parse cannot lend old command ids to a raw replacement', async () => {
  const scene = (scene_tag: string) => ({
    scene_tag,
    on_open_commands: ['/say same', '/say ' + scene_tag]
  })
  const doc = (...names: string[]) =>
    JSON.stringify({ 'minecraft:npc_dialogue': { scenes: names.map(scene) } })
  const entered = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<void>()
  const f = await canonicalFeatureFixture(
    'dialogue',
    doc('first', 'second'),
    modelValue => ({ modelValue, documentKey: 'guide' }),
    true,
    async value => {
      if (value.includes('waiting')) {
        entered.resolve()
        await pending.promise
      }
      return JSON.parse(value)
    }
  )
  cleanups.push(f.dispose)
  const view = render(() => <DialogueEditor model={f.model()} />)
  cleanups.push(view.unmount)
  fireEvent.input(view.getByRole('textbox', { name: 'NPC name' }), { target: { value: 'waiting' } })
  await entered.promise
  const field = view.getByRole('textbox', { name: 'On open command 1' })
  field.focus()
  fireEvent.input(field, { target: { value: '/say my-draft' } })
  flush()
  const changed = f.resource.commitSource(doc('second'))
  pending.resolve()
  await changed
  await f.resource.flush()
  flush()
  await settledTick()
  fireEvent.blur(field)
  await f.resource.flush()
  expect(f.resource.source.value).toBe(doc('second'))
})
it.each(['Scene tag', 'Command 1', 'NPC name', 'Dialogue text'])(
  'edit during unrelated reload of second scene %s',
  async name => {
    const f = await renderDialogue(source)
    const field = f.view.getByRole('textbox', { name })
    field.focus()
    const applying = f.resource.applyExternal(source.replace('Goodbye', 'Later'))
    fireEvent.input(field, { target: { value: 'my-draft' } })
    flush()
    fireEvent.blur(field)
    flush()
    expect(await applying).toBe('applied')
    await f.resource.flush()
    flush()
    await settledTick()
    expect(f.resource.source.value).toContain('Later')
    expect(f.resource.source.value).toContain('my-draft')
  }
)

it.each(['Scene tag', 'Command 1', 'NPC name', 'Dialogue text', 'NPC name with reordered keys'])(
  'keeps %s while another field in the same scene reloads',
  async fieldName => {
    const f = await renderDialogue(source)
    const reorder = fieldName.endsWith('keys')
    const field = f.view.getByRole('textbox', { name: reorder ? 'NPC name' : fieldName })
    field.focus()
    const changed = reorder
      ? source.replace(
          '"scene_tag":"first","npc_name":"Guide"',
          '"npc_name":"Guide","scene_tag":"first"'
        )
      : source.replace('Next', 'Continue')
    const applying = f.resource.applyExternal(changed)
    fireEvent.input(field, { target: { value: 'my-draft' } })
    flush()
    fireEvent.blur(field)
    flush()
    expect(await applying).toBe('applied')
    await f.resource.flush()
    expect(f.resource.source.value).toContain(reorder ? 'Next' : 'Continue')
    expect(f.resource.source.value).toContain('my-draft')
  }
)

it.each([false, true])(
  'keeps the selected scene after moving it and reloading its neighbor (typing %s)',
  async typing => {
    const f = await renderDialogue(source)
    const row = f.view.getByRole('option', { name: /first/ })
    row.focus()
    fireEvent.keyDown(row, { key: ' ' })
    fireEvent.keyDown(row, { key: 'ArrowDown' })
    flush()
    await settledTick()
    fireEvent.keyDown(row, { key: ' ' })
    await f.resource.flush()
    flush()
    await f.resource.save()
    await settledTick()
    const field = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
    expect(field.value).toBe('first')
    field.focus()
    if (typing) fireEvent.input(field, { target: { value: 'my-draft' } })
    flush()
    expect(
      await f.resource.applyExternal(f.resource.source.value.replace('Goodbye', 'Later'))
    ).toBe('applied')
    await f.resource.flush()
    flush()
    await settledTick()
    expect(field.value).toBe(typing ? 'my-draft' : 'first')
    fireEvent.blur(field)
    await f.resource.flush()
    expect(JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[1].scene_tag).toBe(
      typing ? 'my-draft' : 'first'
    )
  }
)

it.each([false, true])(
  'does not merge an external retarget with a queued choice edit (neighbor %s)',
  async neighbor => {
    const initial =
      '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"first","buttons":[{"name":"Next","commands":["/dialogue change @s second","/say next"]}]},{"scene_tag":"second"}]}}'
    const f = await renderDialogue(initial)
    const field = f.view.getByRole('textbox', { name: 'Command 1' })
    field.focus()
    const applying = f.resource.applyExternal(initial.replace('@s second', '@s first'))
    if (neighbor) {
      const other = f.view.getByRole('textbox', { name: 'Command 2' })
      fireEvent.input(other, { target: { value: '/say edited' } })
      flush()
      fireEvent.blur(other)
      flush()
    }
    fireEvent.input(field, { target: { value: '/dialogue change @s second @p' } })
    flush()
    fireEvent.blur(field)
    expect(await applying).toBe('applied')
    await f.resource.flush()
    expect(
      JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes[0].buttons[0].commands
    ).toEqual(['/dialogue change @s second @p', neighbor ? '/say edited' : '/say next'])
  }
)

it('does not treat an external target change as a scene rename during typing', async () => {
  const initial = source.replace(
    '"npc_name"',
    '"on_open_commands":["/dialogue change @s first"],"npc_name"'
  )
  const f = await renderDialogue(initial)
  const field = f.view.getByRole('textbox', { name: 'On open command 1' })
  field.focus()
  fireEvent.input(field, { target: { value: '/say draft' } })
  flush()
  const changed = initial.replace('/dialogue change @s first', '/dialogue change @s second')
  expect(await f.resource.applyExternal(changed)).toBe('applied')
  await f.resource.flush()
  flush()
  await settledTick()
  fireEvent.blur(field)
  await f.resource.flush()
  expect(f.view.getByText('An unsaved draft no longer matches a row in this file.')).toBeTruthy()
  expect(f.resource.source.value).toBe(changed)
})

it('leaves externally replaced open commands intact when their old field submits', async () => {
  const initial = source.replace('"npc_name"', '"on_open_commands":["/say old"],"npc_name"')
  const f = await renderDialogue(initial)
  const field = f.view.getByRole('textbox', { name: 'On open command 1' })
  field.focus()
  const changed = initial.replace('/say old', '/say external')
  const applying = f.resource.applyExternal(changed)
  fireEvent.input(field, { target: { value: '/say draft' } })
  flush()
  fireEvent.blur(field)
  expect(await applying).toBe('applied')
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.view.getByText('This command list changed before your edit.')).toBeTruthy()
  expect(f.resource.source.value).toBe(changed)
})

it.each(['both commands', 'first command', 'same commands', 'same tags', 'same tags and commands'])(
  'submits an edit to the original row while reloading choices with %s',
  async mode => {
    const data = JSON.parse(source)
    const [first, second] = data['minecraft:npc_dialogue'].scenes
    const duplicateTag = mode.includes('tags')
    if (duplicateTag) second.scene_tag = first.scene_tag
    const same = mode === 'same commands' || mode === 'same tags and commands'
    first.buttons = [
      { name: 'Buy', commands: ['/say A'] },
      { name: 'Sell', commands: [same ? '/say A' : '/say B'] }
    ]
    const f = await renderDialogue(JSON.stringify(data))
    const name = same ? 'Command 1' : duplicateTag ? 'NPC name' : 'Choice label'
    const field = f.view.getAllByRole('textbox', { name })[0]!
    field.focus()
    if (same) first.text = 'Later'
    else if (duplicateTag) second.text = 'Later'
    else {
      first.buttons[0].commands = ['/say external']
      if (mode === 'both commands') first.buttons[1].commands = ['/say A']
    }
    const applying = f.resource.applyExternal(JSON.stringify(data))
    fireEvent.input(field, { target: { value: same ? '/say draft' : 'Buy now' } })
    flush()
    fireEvent.blur(field)
    expect(await applying).toBe('applied')
    await f.resource.flush()
    if (same) first.buttons[0].commands = ['/say draft']
    else if (duplicateTag) first.npc_name = 'Buy now'
    else first.buttons[0].name = 'Buy now'
    expect(JSON.parse(f.resource.source.value)).toEqual(data)
  }
)

it('warns instead of replacing an externally expanded choice command list', async () => {
  const f = await renderDialogue(source)
  const field = f.view.getByRole('textbox', { name: 'Command 1' })
  field.focus()
  const changed = source.replace(
    '"/dialogue change @e second"',
    '"/say added","/dialogue change @e second"'
  )
  const applying = f.resource.applyExternal(changed)
  fireEvent.input(field, { target: { value: '/say draft' } })
  flush()
  fireEvent.blur(field)
  expect(await applying).toBe('applied')
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.resource.source.value).toBe(changed)
  expect(f.view.getByText('An unsaved draft no longer matches a row in this file.')).toBeTruthy()
})

it('follows a uniquely tagged scene moved externally while the tag is being edited', async () => {
  const f = await renderDialogue(source)
  const field = f.view.getByRole('textbox', { name: 'Scene tag' }) as HTMLInputElement
  field.focus()
  fireEvent.input(field, { target: { value: 'my-draft' } })
  flush()
  const data = JSON.parse(source)
  data['minecraft:npc_dialogue'].scenes.reverse()
  expect(await f.resource.applyExternal(JSON.stringify(data))).toBe('applied')
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.view.queryByText('An unsaved draft no longer matches a row in this file.')).toBeNull()
  expect(field.value).toBe('my-draft')
  fireEvent.blur(field)
  await f.resource.flush()
  expect(
    JSON.parse(f.resource.source.value)['minecraft:npc_dialogue'].scenes.map(
      (scene: { scene_tag: string }) => scene.scene_tag
    )
  ).toEqual(['second', 'my-draft'])
})

it('searches a long target picker without mounting all its choices', async () => {
  const data = JSON.parse(source)
  for (let i = 0; i < 200; i++)
    data['minecraft:npc_dialogue'].scenes.push({ scene_tag: 'destination' + i, text: 'hello' })
  const f = await renderDialogue(JSON.stringify(data))
  const input = f.view.getByRole('combobox', { name: 'Target scene' })
  fireEvent.focus(input)
  fireEvent.input(input, { target: { value: 'destination189' } })
  const choice = await within(document.body).findByRole('option', { name: 'destination189' })
  expect(within(document.body).getAllByRole('option').length).toBeLessThan(60)
  fireEvent.click(choice)
  await f.resource.flush()
  expect(f.resource.source.value).toContain('/dialogue change @e destination189')
})
