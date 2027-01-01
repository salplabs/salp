import { editorServices } from '../../../test/editorServices'
import { savesBytes, savesText } from '../../../test/savedFiles'
import { expect, it, vi } from 'vitest'
import { createProjectBinaryResource } from './binaryResource'
import { createProjectDocumentResource } from './editorResources'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'

const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }

it('refuses text edits, transformations, transaction staging and saves until adoption', async () => {
  const file = { path: vanillaResourcePath(version, 'behavior_pack/entities/bee.json') }
  const saveText = vi.fn(async () => true)
  const resource = createProjectDocumentResource({
    identity: file.path,
    file,
    initialSource: '{}',
    services: editorServices({ saveText: savesText(saveText) })
  })
  try {
    await resource.flush()
    expect(await resource.commit('{"changed":true}')).toBe(false)
    expect(await resource.commit('invalid', { allowInvalid: true })).toBe(false)
    const update = vi.fn(() => '{"changed":true}')
    expect(await resource.edit(update)).toBe(false)
    expect(update).not.toHaveBeenCalled()
    expect(resource.canStageSource(resource.snapshot().revision)).toBe(false)
    expect(await resource.save()).toBe(false)
    expect(resource.snapshot().source).toBe('{}')
    expect(resource.snapshot().dirty).toBe(false)
    expect(saveText).not.toHaveBeenCalled()
    file.path = 'BP/entities/bee.json'
    expect(await resource.commit('{"changed":true}')).toBe(true)
    expect(await resource.save()).toBe(true)
    expect(saveText).toHaveBeenCalledWith('BP/entities/bee.json', '{"changed":true}')
  } finally {
    resource.dispose()
  }
})

it('reads a read-only file again that could not be read', async () => {
  const path = vanillaResourcePath(version, 'behavior_pack/entities/bee.json')
  const publishOverlay = vi.fn()
  const readExternalText = vi
    .fn(async () => '{"bee":true}')
    .mockRejectedValueOnce(new Error('Offline'))
  const resource = createProjectDocumentResource({
    identity: path,
    file: { path },
    services: editorServices({ readExternalText, publishOverlay })
  })
  try {
    await resource.flush()
    expect(resource.snapshot().error).toBe('Offline')
    expect(await resource.revert()).toBe(true)
    expect(resource.snapshot()).toMatchObject({ source: '{"bee":true}', error: null, dirty: false })
    // It is no file of the project, and a text tab must not open for it.
    expect(publishOverlay).not.toHaveBeenCalled()
  } finally {
    resource.dispose()
  }
})

it('refuses binary edits and staging while allowing preview decode and later adoption', async () => {
  const file = { path: vanillaResourcePath(version, 'resource_pack/textures/entity/bee.png') }
  const saveBytes = vi.fn(async () => true)
  const resource = createProjectBinaryResource({
    identity: file.path,
    file,
    decode: bytes => bytes[0]!,
    encode: value => new Uint8Array([value]),
    clone: value => value,
    services: editorServices({
      readBytes: async () => new Uint8Array([1]),
      saveBytes: savesBytes(saveBytes)
    })
  })
  try {
    await resource.load(new Uint8Array([1]))
    expect(resource.value.value).toBe(1)
    expect(await resource.commit(2)).toBe(false)
    expect(resource.canStageValue(resource.snapshot().revision)).toBe(false)
    expect(await resource.save()).toBe(false)
    expect(saveBytes).not.toHaveBeenCalled()
    file.path = 'RP/textures/entity/bee.png'
    expect(await resource.commit(2)).toBe(true)
    expect(await resource.save()).toBe(true)
  } finally {
    resource.dispose()
  }
})
