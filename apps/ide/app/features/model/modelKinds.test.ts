import {
  supportsServerEntityPreviewType,
  supportsServerBlockPreviewType
} from '~/features/serverPreview/serverPreviewKinds'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  bedrockFileType,
  clearBedrockFileTypeCache,
  resolveBedrockFileType
} from '~/files/bedrockFileTypes'
import {
  modelPreviewSeedKindForPath,
  supportsAnimationEditType,
  supportsModelEdit,
  supportsModelEditSeedType
} from './modelKinds'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  classifyBedrockFile: vi.fn(async (path: string) => {
    const ids: Record<string, string> = {
      'RP/animations/client.animation.json': 'clientAnimation',
      'BP/animations/server.animation.json': 'animation',
      'RP/models/entity/cow.geo.json': 'geometry',
      'RP/models/blocks/table.geo.json': 'geometry',
      'RP/models/entity/BOAT_BIG.GEO.JSON': 'geometry',
      'RP\\models\\entity\\boat_big.geo.json': 'geometry',
      'RP/models/entity/boat.json': 'geometry',
      'RP/models/blocks/table.json': 'geometry',
      'RP/entity/cow.entity.json': 'clientEntity',
      'RP/attachables/wrench.attachable.json': 'attachable',
      'BP/blocks/custom_block.json': 'block',
      'BP/entities/cow.json': 'entity'
    }
    return ids[path] ?? null
  })
}))

describe('modelKinds', () => {
  beforeEach(() => clearBedrockFileTypeCache())

  it('detects geometry files', async () => {
    await Promise.all([
      resolveBedrockFileType('RP/models/entity/cow.geo.json'),
      resolveBedrockFileType('RP/models/blocks/table.geo.json')
    ])
    expect(modelPreviewSeedKindForPath('RP/models/entity/cow.geo.json')).toBe('geometry')
    expect(modelPreviewSeedKindForPath('RP/models/blocks/table.geo.json')).toBe('geometry')
  })

  it('detects client entity and behavior files', async () => {
    await Promise.all([
      resolveBedrockFileType('RP/entity/cow.entity.json'),
      resolveBedrockFileType('BP/blocks/custom_block.json'),
      resolveBedrockFileType('BP/entities/cow.json')
    ])
    expect(modelPreviewSeedKindForPath('RP/entity/cow.entity.json')).toBe('clientEntity')
    expect(modelPreviewSeedKindForPath('BP/blocks/custom_block.json')).toBe('block')
    expect(modelPreviewSeedKindForPath('BP/entities/cow.json')).toBe('entity')
    expect(supportsModelEditSeedType(bedrockFileType('BP/blocks/custom_block.json'))).toBe(true)
    expect(supportsServerEntityPreviewType(bedrockFileType('BP/entities/cow.json'))).toBe(true)
    expect(supportsServerBlockPreviewType(bedrockFileType('BP/blocks/custom_block.json'))).toBe(
      true
    )
  })

  it('allows attachables to seed the Bedrock Model Studio', async () => {
    await resolveBedrockFileType('RP/attachables/wrench.attachable.json')
    expect(modelPreviewSeedKindForPath('RP/attachables/wrench.attachable.json')).toBe('attachable')
    expect(
      supportsModelEditSeedType(bedrockFileType('RP/attachables/wrench.attachable.json'))
    ).toBe(true)
  })

  it('ignores unrelated paths', async () => {
    await Promise.all([
      resolveBedrockFileType('BP/manifest.json'),
      resolveBedrockFileType('RP/textures/entity/cow.png')
    ])
    expect(modelPreviewSeedKindForPath('BP/manifest.json')).toBeNull()
    expect(modelPreviewSeedKindForPath('RP/textures/entity/cow.png')).toBeNull()
  })

  it('offers visual editors only for resource-pack entity and animation files', async () => {
    await Promise.all([
      resolveBedrockFileType('BP/animations/server.animation.json'),
      resolveBedrockFileType('RP/animations/client.animation.json'),
      resolveBedrockFileType('BP/entities/cow.json'),
      resolveBedrockFileType('RP/entity/cow.entity.json')
    ])
    expect(supportsAnimationEditType(bedrockFileType('BP/animations/server.animation.json'))).toBe(
      false
    )
    expect(supportsAnimationEditType(bedrockFileType('RP/animations/client.animation.json'))).toBe(
      true
    )
    expect(supportsModelEditSeedType(bedrockFileType('BP/entities/cow.json'))).toBe(false)
    expect(supportsModelEditSeedType(bedrockFileType('RP/entity/cow.entity.json'))).toBe(true)
  })

  it('enables editing for geometry paths and established model folders', async () => {
    await Promise.all([
      resolveBedrockFileType('RP/models/entity/cow.geo.json'),
      resolveBedrockFileType('RP/models/blocks/table.geo.json'),
      resolveBedrockFileType('RP/models/entity/BOAT_BIG.GEO.JSON'),
      resolveBedrockFileType('RP\\models\\entity\\boat_big.geo.json'),
      resolveBedrockFileType('RP/custom/boat.geometry.json'),
      resolveBedrockFileType('RP/models/entity/boat.json'),
      resolveBedrockFileType('RP/models/blocks/table.json'),
      resolveBedrockFileType('RP/entity/cow.entity.json')
    ])
    expect(supportsModelEdit('RP/models/entity/cow.geo.json')).toBe(true)
    expect(supportsModelEdit('RP/models/blocks/table.geo.json')).toBe(true)
    expect(supportsModelEdit('RP/models/entity/BOAT_BIG.GEO.JSON')).toBe(true)
    expect(supportsModelEdit('RP\\models\\entity\\boat_big.geo.json')).toBe(true)
    expect(supportsModelEdit('RP/custom/boat.geometry.json')).toBe(false)
    expect(supportsModelEdit('RP/models/entity/boat.json')).toBe(true)
    expect(supportsModelEdit('RP/models/blocks/table.json')).toBe(true)
    expect(supportsModelEdit('RP/entity/cow.entity.json')).toBe(false)
  })
})
