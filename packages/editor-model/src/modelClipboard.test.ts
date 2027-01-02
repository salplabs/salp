import { setGeometryField } from './geometryEditor'
import { describe, expect, it } from 'vite-plus/test'
import { copyModelElements, pasteModelElements, uniqueElementName } from './modelClipboard'
import type { EditableGeometry } from './geometryEditor'

function geometry(): EditableGeometry {
  return {
    description: { identifier: 'geometry.test' },
    bones: [
      { name: 'body', cubes: [{ origin: [0, 0, 0], size: [2, 2, 2], uv: [0, 0] }] },
      { name: 'leg0', parent: 'body', cubes: [{ origin: [1, 0, 0], size: [1, 4, 1], uv: [0, 8] }] },
      { name: 'foot', parent: 'leg0', cubes: [], locators: { toe: { offset: [0, 0, 1] } } },
      { name: 'head', cubes: [] }
    ]
  }
}

describe('uniqueElementName', () => {
  it('advances past occupied suffixes beyond the safe integer range', () => {
    const taken = new Set(['leg9007199254740992', 'leg9007199254740993'])
    const checked = new Set<string>()
    const name = uniqueElementName('leg9007199254740992', candidate => {
      if (checked.has(candidate)) throw new Error('Repeated candidate: ' + candidate)
      checked.add(candidate)
      return taken.has(candidate)
    })
    expect(name).toBe('leg9007199254740994')
  })

  it('increments trailing numbers or appends one', () => {
    const taken = new Set(['leg0', 'leg1', 'head'])
    expect(uniqueElementName('leg0', name => taken.has(name))).toBe('leg2')
    expect(uniqueElementName('head', name => taken.has(name))).toBe('head2')
    expect(uniqueElementName('free', name => taken.has(name))).toBe('free')
  })
})

describe('model clipboard', () => {
  it('copies bone subtrees and skips elements already inside them', () => {
    const payload = copyModelElements(geometry(), [
      { kind: 'bone', bone: 'leg0' },
      { kind: 'locator', bone: 'foot', name: 'toe' },
      { kind: 'cube', bone: 'body', index: 0 }
    ])!
    expect(payload.bones.map(bone => bone.name)).toEqual(['leg0', 'foot'])
    expect(payload.locators).toEqual([])
    expect(payload.cubes).toHaveLength(1)
  })

  it('pastes bone subtrees with unique names and remapped parents', () => {
    const target = geometry()
    const payload = copyModelElements(target, [{ kind: 'bone', bone: 'leg0' }])!
    const pasted = pasteModelElements(target, payload, null)
    expect(pasted.bones).toEqual(['leg1', 'foot2'])
    const leg = target.bones.find(bone => bone.name === 'leg1')!
    const foot = target.bones.find(bone => bone.name === 'foot2')!
    // The pasted root keeps its still-existing parent; the child follows the renamed copy.
    expect(leg.parent).toBe('body')
    expect(foot.parent).toBe('leg1')
    // Locator names stay unique across the geometry.
    expect(Object.keys(foot.locators ?? {})).toEqual(['toe2'])
  })

  it('keeps a cut __proto__ locator as an own key when pasted beside another locator', () => {
    const target = geometry()
    const source = target.bones[0]!
    setGeometryField(source, 'locators', { ['__proto__']: { offset: [1, 2, 3] } })
    const payload = copyModelElements(target, [
      { kind: 'locator', bone: 'body', name: '__proto__' }
    ])!
    setGeometryField(source, 'locators', undefined)
    const pasted = pasteModelElements(target, payload, 'foot')
    expect(pasted.locators).toEqual([{ bone: 'foot', name: '__proto__' }])
    const locators = target.bones[2]!.locators!
    expect(JSON.parse(JSON.stringify(locators))).toEqual({
      toe: { offset: [0, 0, 1] },
      ['__proto__']: { offset: [1, 2, 3] }
    })
    expect(Object.getPrototypeOf(locators)).toBe(Object.prototype)
  })

  it('ignores a locator reference that only exists on the prototype', () => {
    expect(
      copyModelElements(geometry(), [{ kind: 'locator', bone: 'foot', name: '__proto__' }])
    ).toBeNull()
  })

  it('pastes into the target bone', () => {
    const target = geometry()
    const payload = copyModelElements(target, [
      { kind: 'bone', bone: 'head' },
      { kind: 'cube', bone: 'body', index: 0 },
      { kind: 'locator', bone: 'foot', name: 'toe' }
    ])!
    const pasted = pasteModelElements(target, payload, 'leg0')
    expect(target.bones.find(bone => bone.name === pasted.bones[0])?.parent).toBe('leg0')
    expect(pasted.cubes).toEqual([{ bone: 'leg0', index: 1 }])
    expect(pasted.locators).toEqual([{ bone: 'leg0', name: 'toe2' }])
  })

  it('drops parents that no longer exist when pasting at the root', () => {
    const source = geometry()
    const payload = copyModelElements(source, [{ kind: 'bone', bone: 'foot' }])!
    const target: EditableGeometry = { description: { identifier: 'geometry.other' }, bones: [] }
    pasteModelElements(target, payload, null)
    expect(target.bones[0]?.parent).toBeUndefined()
  })

  it('copies from proxied (reactive) geometry', () => {
    const source = geometry()
    const proxied = new Proxy(source, {})
    proxied.bones = source.bones.map(bone => new Proxy(bone, {}))
    const payload = copyModelElements(proxied, [{ kind: 'bone', bone: 'head' }])!
    expect(payload.bones[0]?.name).toBe('head')
  })
})
