import { expect, it, vi } from 'vitest'
import { createProjectDocumentResource, createProjectBinaryResource } from './editorResources'
import { vanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'

const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }

it('refuses text edits, transformations, transaction staging and saves until adoption', async () => {
  let path = vanillaResourcePath(version, 'behavior_pack/entities/bee.json')
  const saveText = vi.fn(async () => true)
  const resource = createProjectDocumentResource({
    identity: path,
    path: () => path,
    parse: async source => JSON.parse(source),
    initialSource: '{}',
    services: { saveText }
  })
  try {
    await resource.flush()
    expect(await resource.commit('{"changed":true}')).toBe(false)
    expect(await resource.commitSource('invalid')).toBe(false)
    const update = vi.fn(() => '{"changed":true}')
    expect(await resource.transform(update)).toBe(false)
    expect(update).not.toHaveBeenCalled()
    expect(resource.canStageSource(resource.snapshot().revision, 'changed')).toBe(false)
    expect(await resource.save()).toBe(false)
    expect(resource.snapshot().source).toBe('{}')
    expect(resource.snapshot().dirty).toBe(false)
    expect(saveText).not.toHaveBeenCalled()
    path = 'BP/entities/bee.json'
    expect(await resource.commit('{"changed":true}')).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(saveText).toHaveBeenCalledWith(path, '{"changed":true}')
  } finally {
    resource.dispose()
  }
})

it('refuses binary edits and staging while allowing preview decode and later adoption', async () => {
  let path = vanillaResourcePath(version, 'resource_pack/textures/entity/bee.png')
  const saveBytes = vi.fn(async () => true)
  const resource = createProjectBinaryResource({
    identity: path,
    path: () => path,
    decode: bytes => bytes[0]!,
    encode: value => new Uint8Array([value]),
    clone: value => value,
    services: { saveBytes }
  })
  try {
    await resource.load(new Uint8Array([1]))
    expect(resource.value.value).toBe(1)
    expect(await resource.commit(2)).toBe(false)
    expect(resource.canStageValue(resource.snapshot().revision)).toBe(false)
    expect(await resource.save()).toBe(false)
    expect(saveBytes).not.toHaveBeenCalled()
    path = 'RP/textures/entity/bee.png'
    expect(await resource.commit(2)).toBe(true)
    expect(await resource.save()).toBe(true)
  } finally {
    resource.dispose()
  }
})
