import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from '@solidjs/signals'
import { FlowLayoutFile } from '@salplabs/editor-flow'
import { FormDocument } from '@salplabs/editor-json-form'
import { Edits, SharedTape, Tape, valueOf } from '@salplabs/json-source/tape'
import { EditorDocument, Text, type Changes } from '@salplabs/pegea/document'
import { parseGeometryDocument, type GeometryDocument } from '@salplabs/editor-model'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { createDocumentResource } from '~/workbench/resources/documentResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { acquireModelResource } from '~/features/model/modelEditorResource'
import { createParticleDocument } from '~/features/particle/runtime/particleDocument'
import { editJigsawDocument, setStructureField } from '~/features/structure/jigsaw/jigsawEdits'
import {
  appendFlipbookEntryChanges,
  updateFlipbookEntryChanges
} from '~/features/texture/flipbookDocument'
import { TransformerFile } from '~/features/json-form/transformerFile'
import { PreviewAssetStore } from '~/shared/preview/assetStore'
import { DialogueSource } from '~/features/dialogue/runtime/dialogueSource'

const updates = vi.spyOn(Tape.prototype, 'update')
const wholeReads = vi.spyOn(Tape.prototype as never as { readAll(): boolean }, 'readAll')

afterEach(() => {
  updates.mockClear()
  wholeReads.mockClear()
})

describe('shared tape across every studio', () => {
  it('shares one tape across multiple FlowLayoutFile views and a form, and drops it on dispose', () => {
    const source = `{
  // layout comment
  "version": 3,
  "layouts": {
    "a.json": { "cards": { "/a": [10, 20] } },
    "b.json": { "cards": { "/b": [30, 40] } }
  }
}
`
    const document = new EditorDocument(source)
    const files = [
      new FlowLayoutFile(document),
      new FlowLayoutFile(document),
      new FlowLayoutFile(document)
    ]
    const form = new FormDocument(document)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(files[0]!.tape).toBe(form.tape)
    expect(files[1]!.tape).toBe(files[0]!.tape)
    expect(files[2]!.tape).toBe(files[0]!.tape)

    const changes = files[0]!.move('a.json', new Map([['/a', [55, 66]]]))!
    document.edit({ changes })
    expect(updates).toHaveBeenCalledTimes(1)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(files[2]!.read('a.json')?.places.get('/a')).toEqual([55, 66])
    expect(document.text.toString()).toContain('// layout comment')

    for (const file of files) file.dispose()
    form.dispose()
    expect(document.structure).toBeUndefined()
  })

  it('shares one tape across ModelResource, FormDocument and preview, and cleans up on dispose', async () => {
    const source = `{
  // model comment
  "format_version": "1.12.0",
  "minecraft:geometry": [
    {
      "description": { "identifier": "geometry.demo", "texture_width": 64, "texture_height": 64 },
      "bones": [
        { "name": "root", "pivot": [0, 0, 0], "cubes": [{ "origin": [0, 0, 0], "size": [4, 4, 4], "uv": [0, 0] }] }
      ]
    }
  ]
}
`
    const store = new EditorResourceRegistry()
    const docHandle = store.acquire(
      'document:json:RP/models/entity/demo.geo.json',
      () =>
        createDocumentResource({
          identity: 'document:json:RP/models/entity/demo.geo.json',
          sourcePath: 'RP/models/entity/demo.geo.json',
          initialSource: source,
          readValue: doc => valueOf(doc, doc)
        }),
      true
    )
    await docHandle.resource.flush()
    wholeReads.mockClear()
    updates.mockClear()

    const form = new FormDocument(docHandle.resource.document)
    const modelHandle = acquireModelResource('RP/models/entity/demo.geo.json', null, store, () =>
      store.acquire(
        'document:json:RP/models/entity/demo.geo.json',
        () => {
          throw new Error('should reuse existing document')
        },
        true
      )
    )
    const initialGeo = parseGeometryDocument(
      valueOf(docHandle.resource.document, docHandle.resource.document)
    )!
    await modelHandle.resource.load({
      geometry: initialGeo,
      geometrySourceSnapshot: source,
      geometryPath: 'RP/models/entity/demo.geo.json',
      animation: null,
      animationSourceSnapshot: null,
      animationPath: null,
      animationDirty: false,
      locks: {},
      selection: { geometry: 0, bone: 'root', cube: 0, locator: null, face: 'north' }
    })
    expect(wholeReads).toHaveBeenCalledTimes(1)
    updates.mockClear()

    const nextGeo: GeometryDocument = {
      ...initialGeo,
      geometries: initialGeo.geometries.map(g => ({
        ...g,
        bones: g.bones.map(b => ({ ...b, pivot: [4, 5, 6] }))
      }))
    }
    const before = modelHandle.resource.snapshot().value!
    await modelHandle.resource.commit(
      { ...before, geometry: nextGeo },
      {
        before,
        label: 'move pivot',
        fields: [
          {
            path: ['geometries', '0', 'bones', '0', 'pivot'],
            before: [0, 0, 0],
            after: [4, 5, 6]
          }
        ]
      }
    )
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(updates).toHaveBeenCalledTimes(1)
    expect(docHandle.resource.snapshot().source).toContain('// model comment')
    expect(docHandle.resource.snapshot().source).toContain('[4, 5, 6]')

    form.dispose()
    modelHandle.resource.dispose()
    modelHandle.release()
    const shared = docHandle.resource.document.structure as SharedTape
    expect(shared.isLive).toBe(false)
    expect(shared.isRead).toBe(false)
    updates.mockClear()
    docHandle.resource.document.edit({
      changes: [{ from: 0, to: 0, insert: Text.of(' ') }]
    })
    expect(updates).not.toHaveBeenCalled()
    docHandle.resource.dispose()
    docHandle.release()
    store.clear()
  })

  it('shares one tape for Particle Studio, FormDocument and PreviewAssetStore, keeps distant edits separate, and preserves last good value while broken', async () => {
    const source = `{\r\n  // keep header\r\n  "format_version": "1.10.0",\r\n  "particle_effect": {\r\n    "description": {\r\n      "identifier": "demo:spark",\r\n      "basic_render_parameters": { "material": "particles_alpha", "texture": "textures/particle/particles" }\r\n    },\r\n    "components": {\r\n      "minecraft:emitter_rate_steady": { "spawn_rate": 10, "max_particles": 50 },\r\n      "minecraft:emitter_lifetime_events": { "creation_event": "boom" }\r\n    },\r\n    "events": {\r\n      "boom": { "particle_effect": { "effect": "demo:sub", "type": "emitter" } }\r\n    }\r\n  }\r\n}\r\n`
    const resource = createDocumentResource({
      identity: 'document:json:rp/particles/demo.particle.json',
      initialSource: source,
      readValue: doc => valueOf(doc, doc)
    })
    await resource.flush()
    expect(wholeReads).toHaveBeenCalledTimes(1)

    const form = new FormDocument(resource.document)
    const parseJsonc = vi.fn(async (text: string) => JSON.parse(text))
    const assetStore = new PreviewAssetStore({
      sources: new WorkspaceSources(),
      readText: async () => source,
      readBytes: async () => new Uint8Array(),
      parseJsonc,
      getDocument: () => resource.document
    })

    const opened = await assetStore.readAssetJson('RP/particles/demo.particle.json')
    expect(parseJsonc).not.toHaveBeenCalled()
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(opened.source).toBe(resource.parsed.value)

    const { dispose, pd } = createRoot(dispose => ({
      dispose,
      pd: createParticleDocument({
        path: () => 'RP/particles/demo.particle.json',
        readonly: () => false,
        resource: () => resource,
        onCommitted: () => {}
      })
    }))

    // Capture exact Changes emitted on a distant renameEvent edit.
    const recorded: Changes[] = []
    const stopCapture = resource.document.subscribe(({ changes }) => {
      if (changes.length) recorded.push(changes)
    })
    updates.mockClear()
    await pd.edit({ kind: 'renameEvent', from: 'boom', to: 'blast' })
    stopCapture()

    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(updates).toHaveBeenCalledTimes(1)
    expect(recorded).toHaveLength(1)
    // Two distant edits (creation_event + events key) stay separate spans instead of one merged diff.
    expect(recorded[0]!.length).toBe(2)
    expect(resource.snapshot().source).toContain('\r\n')
    expect(resource.snapshot().source).toContain('// keep header')
    expect(resource.snapshot().source).toContain('"blast"')

    // Undo restores both views together.
    await pd.undo()
    expect(updates).toHaveBeenCalledTimes(2)
    expect(resource.snapshot().source).toContain('"boom"')

    // Broken text while typing keeps last good parsed value until repaired.
    const lastGood = pd.parsed()
    const pos = resource.document.text.toString().indexOf(': 10') + 2
    resource.document.edit({ changes: [{ from: pos, to: pos + 2, insert: Text.of('') }] })
    await resource.flush()
    expect(resource.sourceError.value).toBeTruthy()
    expect(pd.parsed()).toBe(lastGood)
    resource.document.edit({ changes: [{ from: pos, to: pos, insert: Text.of('25') }] })
    await resource.flush()
    expect(resource.sourceError.value).toBeNull()
    expect(pd.value('/particle_effect/components/minecraft:emitter_rate_steady/spawn_rate')).toBe(
      25
    )

    dispose()
    assetStore.dispose()
    form.dispose()
    resource.dispose()
  })

  it('keeps Jigsaw multi-field edits as separate local changes on the shared tape', () => {
    const source = `{
  // top comment
  "format_version": "1.21.100",
  "minecraft:jigsaw": {
    "description": { "identifier": "demo:ruin" },
    "max_depth": 4,
    "start_pool": "demo:start",
    "terrain_adaptation": "none"
  }
}
`
    const document = new EditorDocument(source)
    const form = new FormDocument(document)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    updates.mockClear()

    const changes = editJigsawDocument(document, editor => {
      setStructureField(editor, ['max_depth'], 7)
      setStructureField(editor, ['terrain_adaptation'], 'beard_thin')
    })
    expect(changes).toHaveLength(2)
    document.edit({ changes })
    expect(updates).toHaveBeenCalledTimes(1)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(document.text.toString()).toContain('// top comment')
    expect(
      JSON.parse(document.text.toString().replace(/\/\/[^\n]*/g, ''))['minecraft:jigsaw']
    ).toMatchObject({
      max_depth: 7,
      terrain_adaptation: 'beard_thin'
    })
    form.dispose()
    expect(document.structure).toBeUndefined()
  })

  it('edits flipbook_textures.json incrementally on the shared tape, preserving comments and unknown fields', () => {
    const source = `[
  // Lava animation
  {
    "flipbook_texture": "textures/blocks/lava",
    "atlas_tile": "lava",
    "ticks_per_frame": 10,
    "custom_meta": { "keep": true }
  }
]
`
    const document = new EditorDocument(source)
    const form = new FormDocument(document)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    updates.mockClear()

    const changes = updateFlipbookEntryChanges(document, 'textures/blocks/lava', 0, {
      atlas_tile: 'lava_still',
      ticks_per_frame: 15,
      frames: [0, 1]
    })
    document.edit({ changes })
    expect(updates).toHaveBeenCalledTimes(1)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(document.text.toString()).toContain('// Lava animation')
    expect(document.text.toString()).toContain('"custom_meta": { "keep": true }')

    const appended = appendFlipbookEntryChanges(document, {
      flipbook_texture: 'textures/blocks/water',
      atlas_tile: 'water',
      ticks_per_frame: 8
    })
    expect(appended.entryIndex).toBe(1)
    document.edit({ changes: appended.changes })
    expect(updates).toHaveBeenCalledTimes(2)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(document.text.toString()).toContain('// Lava animation')

    form.dispose()
    expect(document.structure).toBeUndefined()
  })

  it('edits transformer comments locally without slicing the whole file', () => {
    const body = JSON.stringify({ big: 'x'.repeat(20_000) }, null, 2)
    const document = new EditorDocument(`/* @omit */\n${body}\n`)
    const form = new FormDocument(document)
    const tf = new TransformerFile(form)
    // The text that the statements below were read from.
    tf['head'] = '/* @omit */\n'
    tf.state.set({
      comment: {
        start: 0,
        end: 11,
        statements: [
          {
            name: 'omit',
            arguments: [],
            options: {},
            argumentLiterals: [],
            optionLiterals: {},
            start: 3,
            end: 8
          }
        ]
      },
      diagnostics: []
    } as never)

    const toStringSpy = vi.spyOn(document.text, 'toString')
    const sliceSpy = vi.spyOn(document.text, 'slice')
    expect(
      tf.edit({
        kind: 'set',
        index: 0,
        statements: [{ name: 'omit', arguments: ['dev'], options: {} }]
      })
    ).toBe(true)
    expect(toStringSpy).not.toHaveBeenCalled()
    expect(sliceSpy).not.toHaveBeenCalledWith(0, document.text.length)
    expect(document.text.slice(0, 20)).toBe('/* @omit(dev) */\n{\n ')

    tf.dispose()
    form.dispose()
    expect(document.structure).toBeUndefined()
  })

  it('shares one tape between DialogueSource and FormDocument and preserves duplicate-scene row identity across undo/redo', async () => {
    const source = `{
  "format_version": "1.17.0",
  "minecraft:npc_dialogue": {
    "scenes": [
      { "scene_tag": "dup", "text": "first" },
      { "scene_tag": "dup", "text": "second" }
    ]
  }
}
`
    const resource = createDocumentResource({
      identity: 'document:json:bp/dialogue/dup.diag.json',
      initialSource: source,
      readValue: doc => valueOf(doc, doc)
    })
    resource.useParsed?.(false)
    await resource.flush()
    wholeReads.mockClear()
    updates.mockClear()

    const form = new FormDocument(resource.document)
    const dialogue = new DialogueSource(resource.document, resource)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(dialogue.tape).toBe(form.tape)

    const firstRowId = dialogue.items[0]!.row.id
    const secondRowId = dialogue.items[1]!.row.id

    // Edit the second duplicate scene through DialogueSource.
    const nextRow = { ...dialogue.items[1]!.row }
    const edits = new Edits(dialogue.tape)
    edits.replace(dialogue.tape.named(dialogue.items[1]!.entry, 'text'), 'second edited')
    dialogue.edit(edits.finish(), [{ at: 1, remove: 1, rows: [nextRow] }])
    expect(updates).toHaveBeenCalledTimes(1)
    expect(wholeReads).toHaveBeenCalledTimes(1)
    expect(dialogue.items[0]!.row.id).toBe(firstRowId)
    expect(dialogue.items[1]!.row.id).toBe(secondRowId)
    expect(dialogue.items[1]!.scene.text).toBe('second edited')

    // Edit the first scene through the FormDocument (second view on the same file).
    expect(
      form.edit({
        kind: 'set',
        pointer: '/minecraft:npc_dialogue/scenes/0/text',
        value: 'first from form'
      })
    ).toBe(true)
    expect(updates).toHaveBeenCalledTimes(2)
    expect(dialogue.items[0]!.scene.text).toBe('first from form')

    // Undo form edit, then undo dialogue edit — duplicate scene row identities stay intact!
    await resource.undo()
    expect(dialogue.items[0]!.scene.text).toBe('first')
    await resource.undo()
    expect(dialogue.items[1]!.scene.text).toBe('second')
    expect(dialogue.items[1]!.row.id).toBe(secondRowId)
    expect(dialogue.items[0]!.row.id).toBe(firstRowId)

    // Redo dialogue edit — row identity still preserved!
    await resource.redo()
    expect(dialogue.items[1]!.scene.text).toBe('second edited')
    expect(dialogue.items[1]!.row.id).toBe(secondRowId)

    dialogue.dispose()
    form.dispose()
    expect(resource.document.structure).toBeUndefined()
    resource.dispose()
  })
})
