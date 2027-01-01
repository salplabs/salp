import { createRoot, flush } from 'solid-js'
import { expect, it } from 'vitest'
import { canonicalFeatureFixture } from '../../runtime/editor/remainders/canonicalFeatureFixture'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'
import { createDialogueStudio } from '../../../app/features/dialogue/runtime/createDialogueStudio'
import { parseDialogueModel, type DialogueScene } from '../../../app/features/dialogue/model'
import { blankJsoncComments } from '@salplabs/json-source'

async function open(source: string) {
  const f = await canonicalFeatureFixture(
    'dialogue',
    source,
    modelValue => ({ modelValue }),
    true,
    value => JSON.parse(blankJsoncComments(value))
  )
  const [api, stop] = createRoot(dispose => {
    const feature = useCanonicalFeature(f.model())
    return [createDialogueStudio(feature.props, feature.runtime), dispose] as const
  })
  flush()
  return {
    api,
    resource: f.resource,
    dispose() {
      stop()
      f.dispose()
    }
  }
}

it('writes exactly the selected span, keeps CRLF and skips no-op history', async () => {
  const text =
    ' {\r\n  "minecraft:npc_dialogue" : { "scenes":[ /*a*/ {"scene_tag":"a","text" : "old", "ext":2.30e+02},\r\n{"scene_tag":"b","text":"old"}]}}'
  const { api, resource, dispose } = await open(text)
  try {
    api.setSceneField('text', 'old')
    expect(resource.history.undoSize).toBe(0)
    const second = api.scenes()[1]
    api.setSceneField('text', 'new')
    await resource.flush()
    flush()
    expect(resource.history.undoSize).toBe(1)
    expect(resource.source.value).toBe(text.replace('old', 'new'))
    expect(api.scenes()[1]).toBe(second)
    await resource.undo()
    expect(resource.source.value).toBe(text)
    await resource.redo()
    expect(resource.source.value).toBe(text.replace('old', 'new'))
    api.setPendingTag('draft')
    const doc = resource.document
    const at = doc.text.toString().lastIndexOf('old')
    doc.edit({ changes: [{ from: at, to: at + 3, insert: doc.text.create('elsewhere') }] })
    flush()
    expect(api.tag()).toBe('draft')
    expect(api.scenes()[1]?.text).toBe('elsewhere')
    await api.commitTag()
    flush()
    expect(api.scenes()[0]?.scene_tag).toBe('draft')
  } finally {
    dispose()
  }
})

it('matches a plain model through mixed scene operations, undo and redo', async () => {
  let seed = 999
  const pick = (count: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % count
  const scenes: DialogueScene[] = Array.from({ length: 18 }, (_, i) => ({
    scene_tag: 's' + i,
    text: 'hello'
  }))
  const source = () => JSON.stringify({ format_version: '1', 'minecraft:npc_dialogue': { scenes } })
  const { api, resource, dispose } = await open(source())
  const doc = resource.document
  const actions = api.exposed.capabilities.dialogue
  try {
    for (let i = 0; i < 240; i++) {
      const index = pick(scenes.length),
        scene = scenes[index]!
      api.selectedSceneIndex[1](index)
      flush()
      const before = doc.text.toString()
      switch (pick(7)) {
        case 0:
          api.setSceneField('text', (scene.text = 'hello ' + i))
          break
        case 1:
          api.setPendingTag((scene.scene_tag = 'tag' + i))
          await api.commitTag()
          break
        case 2: {
          const to = (index + 1 + pick(scenes.length - 1)) % scenes.length
          await api.reorderScenes(index, to)
          scenes.splice(to, 0, ...scenes.splice(index, 1))
          break
        }
        case 3:
          if (scenes.length > 2) {
            await actions.deleteScene()
            scenes.splice(index, 1)
          }
          break
        case 4: {
          await actions.duplicateScene()
          const base = scene.scene_tag + '_copy'
          let tag = base
          for (let n = 2; scenes.some(s => s.scene_tag === tag); n++) tag = base + '_' + n
          scenes.splice(index + 1, 0, { ...structuredClone(scene), scene_tag: tag })
          break
        }
        case 5:
          await actions.addScene()
          scenes.push({ scene_tag: 'scene_' + (scenes.length + 1), text: '' })
          break
        default:
          if ((scene.buttons?.length ?? 0) < 6) {
            api.addButton()
            ;(scene.buttons ??= []).push({ name: 'New choice', commands: [] })
          }
      }
      flush()
      const after = doc.text.toString()
      if (after !== before && i % 4 === 0) {
        await resource.undo()
        flush()
        expect(doc.text.toString()).toBe(before)
        await resource.redo()
        flush()
        expect(doc.text.toString()).toBe(after)
      }
      expect(JSON.parse(after)['minecraft:npc_dialogue'].scenes).toEqual(scenes)
      expect(api.scenes()).toEqual(scenes)
      expect(api.sceneTargetItems().map(item => item.value)).toEqual([
        ...new Set(scenes.map(item => item.scene_tag))
      ])
      expect(api.diagnostics()).toEqual(parseDialogueModel(JSON.parse(source())).diagnostics)
    }
  } finally {
    dispose()
  }
})

it('deletes adjacent lifecycle references together, keeping intervening scenes on undo', async () => {
  const link = ['/dialogue change @s gone']
  const scenes = [
    { scene_tag: 'a', on_close_commands: link, on_open_commands: link },
    { scene_tag: 'untouched', text: 'Hi' },
    { scene_tag: 'gone' },
    { scene_tag: 'last', buttons: [{ commands: link }] }
  ]
  const text = JSON.stringify({ 'minecraft:npc_dialogue': { scenes } })
  const { api, resource, dispose } = await open(text)
  try {
    const other = api.scenes()[1]
    api.selectedSceneIndex[1](2)
    flush()
    await api.exposed.capabilities.dialogue.deleteScene()
    flush()
    expect(api.scenes()[1]).toBe(other)
    expect(JSON.parse(resource.document.text.toString())['minecraft:npc_dialogue'].scenes).toEqual([
      { scene_tag: 'a' },
      scenes[1],
      { scene_tag: 'last', buttons: [{}] }
    ])
    expect(resource.history.undoSize).toBe(1)
    await resource.undo()
    flush()
    expect(resource.document.text.toString()).toBe(text)
    expect(api.scenes()[1]).toBe(other)
    expect(api.scenes()).toEqual(scenes)
  } finally {
    dispose()
  }
})

it('says so when somebody typed before a waiting change had its turn', async () => {
  const { api, resource, dispose } = await open(
    '{"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"a","text":"old"}]}}'
  )
  try {
    const other = Promise.withResolvers<null>()
    void resource.edit(() => other.promise)
    const added = api.exposed.capabilities.dialogue.addScene()
    const { document } = resource
    document.edit({ changes: [{ from: 1, to: 1, insert: document.text.create(' ') }] })
    other.resolve(null)
    await added
    flush()
    expect(api.scenes()).toHaveLength(1)
    expect(api.sourceError[0]()).toMatch(/changed/)
  } finally {
    dispose()
  }
})

it.each(['scene', 'choice'])(
  'keeps a part of a %s removed when another is removed before the first had its turn',
  async place => {
    const parts = ['a', 'b', 'c'].map(text => ({ text }))
    const text = { rawtext: parts }
    const { api, resource, dispose } = await open(
      JSON.stringify({
        'minecraft:npc_dialogue': { scenes: [{ scene_tag: 's', text, buttons: [{ name: text }] }] }
      })
    )
    const remove = (gone: number) => {
      const after = parts.filter((_, at) => at !== gone)
      const change = { after, origins: [0, 1, 2].filter(at => at !== gone) }
      if (place === 'scene') api.setSceneField('text', { rawtext: after }, change)
      else api.setButtonField(0, 'name', { rawtext: after }, change)
    }
    try {
      const other = Promise.withResolvers<null>()
      void resource.edit(() => other.promise)
      remove(0)
      remove(2)
      other.resolve(null)
      await resource.flush()
      flush()
      const scene = api.scenes()[0]!
      expect(place === 'scene' ? scene.text : scene.buttons![0]!.name).toEqual({
        rawtext: [{ text: 'b' }, { text: 'c' }]
      })
      expect(api.referenceStatus[0]()).toMatch(/changed/)
    } finally {
      dispose()
    }
  }
)
