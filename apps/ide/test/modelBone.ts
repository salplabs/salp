import type { EditableBone } from '@salplabs/editor-model'

export function makeBone(name: string, overrides: Partial<EditableBone> = {}): EditableBone {
  return {
    name,
    cubes: [],
    ...overrides
  }
}
