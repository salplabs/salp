import { onTexts } from '@salpland/json-source/testing'
import { describe, expect, it } from 'vite-plus/test'
import * as jsonSource from '@salpland/json-source'
import { arrayBoneRules, objectBoneRules } from './jsoncEdits'
import * as jsoncEdits from './jsoncEdits'

const { jsoncNodeValue } = onTexts(jsonSource)
const { putJsoncValue } = onTexts(jsoncEdits)

describe('bone rules', () => {
  it('edits rules written as one object, one per bone, in no order', () => {
    const source = `{
  // The lid opens.
  "geometry": { "identifier": "geometry.chest", "bone_visibility": { "lid": "q.block_state('open')" } }
}`
    const rules = onTexts(objectBoneRules('/geometry', 'bone_visibility', { literal: true }))
    expect(rules.read(source)).toEqual([{ pattern: 'lid', value: "q.block_state('open')" }])
    expect(rules.ordered).toBe(false)
    let text = rules.add(source, 'latch', 'false')!
    expect(jsoncNodeValue(text, '/geometry/bone_visibility')).toEqual({
      lid: "q.block_state('open')",
      latch: false
    })
    // One rule per bone.
    expect(rules.add(text, 'latch', 'true')).toBeNull()
    text = rules.setPattern(text, 0, 'top')!
    text = rules.setValue(text, 1, 'true')!
    text = rules.remove(text, 0)!
    expect(jsoncNodeValue(text, '/geometry/bone_visibility')).toEqual({ latch: true })
    expect(text).toContain('// The lid opens.')
    expect(rules.move(text, 0, 0)).toBeNull()
  })

  it('makes the parent writable before the first rule', () => {
    const source = `{ "geometry": "geometry.chest" }`
    const rules = onTexts(
      objectBoneRules('/geometry', 'bone_visibility', {
        literal: true,
        prepare: text => {
          const identifier = jsonSource.jsoncNodeValue(text, '/geometry')
          return typeof identifier === 'string'
            ? jsonSource.replaceJsoncValue(text, '/geometry', { identifier })
            : text
        }
      })
    )
    expect(rules.read(source)).toEqual([])
    expect(JSON.parse(rules.add(source, 'lid', 'false')!)).toEqual({
      geometry: { identifier: 'geometry.chest', bone_visibility: { lid: false } }
    })
  })

  it('moves array rules only while each has its object to itself', () => {
    const rules = onTexts(arrayBoneRules('', 'rules'))
    const shared = `{ "rules": [{ "*": "a", "leg": "b" }] }`
    expect(rules.movable(shared)).toBe(false)
    const single = `{ "rules": [{ "*": "a" }, { "leg": "b" }] }`
    expect(JSON.parse(rules.move(single, 1, 0)!).rules).toEqual([{ leg: 'b' }, { '*': 'a' }])
  })

  it('creates the objects a value goes in, and removes only the value', () => {
    const text = putJsoncValue('{}', '', ['a', 'b'], 1)!
    expect(JSON.parse(text)).toEqual({ a: { b: 1 } })
    expect(JSON.parse(putJsoncValue(text, '', ['a', 'b'], undefined)!)).toEqual({ a: {} })
  })
})
