import { describe, expect, it } from 'vitest'
import {
  createFeatureViewResolver,
  type FeatureViewPresentation
} from '@salplabs/ide-runtime/browser/shell'
import type { FeatureGroup } from '@salplabs/ide-runtime/protocol'
import { testFeatureView } from '../../../test/featureView'
import { buildFeatureGroups, featuresAt, indexFeatures, memberGroupCounts } from './featureGroups'

function entity(id: string): FeatureGroup {
  return {
    seedIdentifier: `demo:${id}`,
    seedPath: `BP/entities/${id}.json`,
    members: [
      { path: `BP/entities/${id}.json`, kind: 'entity', role: 'seed', identifiers: [`demo:${id}`] },
      {
        path: `RP/entity/${id}.json`,
        kind: 'clientEntity',
        role: 'connected',
        identifiers: [`demo:${id}`]
      },
      { path: 'RP/textures/shared.png', kind: 'texture', role: 'asset', identifiers: [] }
    ]
  }
}

const gadget: FeatureViewPresentation = {
  category: 'New Gadgets',
  group: 'gadget',
  label: 'Gadget',
  folderLabel: 'Gadgets',
  showFileName: false
}
const fallback: FeatureViewPresentation = {
  category: 'Files',
  group: 'file',
  label: 'File',
  folderLabel: 'Files',
  showFileName: true
}

describe('feature group catalog', () => {
  it('orders groups by category and identifier while keeping shared files in each feature', () => {
    const features = buildFeatureGroups([entity('fox'), entity('cow')], testFeatureView)
    expect(features.map(feature => feature.label)).toEqual(['demo:cow', 'demo:fox'])
    expect(features.map(feature => feature.category)).toEqual(['Entities', 'Entities'])
    expect(new Set(features.map(feature => feature.key)).size).toBe(2)
    expect(features[0]?.categoryKey).toBe(features[1]?.categoryKey)
    for (const feature of features) {
      expect(
        feature.members.find(member => member.path === 'RP/textures/shared.png')
      ).toMatchObject({ kind: 'texture', role: 'asset' })
      expect(feature.paths).toHaveLength(3)
      expect(feature.memberViews.get('RP/textures/shared.png')).toMatchObject({
        label: 'Texture',
        showFileName: false
      })
    }
  })

  it('sorts by category, then label, then seed, whatever order the features come in', () => {
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    let seed = 5
    const random = (count: number) => (seed = (seed * 48271) % 2147483647) % count
    const kinds = ['Entities', 'entities', 'Items', 'Zoo', 'Äpfel']
    const resolve = (kind: string): FeatureViewPresentation => ({ ...fallback, category: kind })
    const groups = Array.from({ length: 600 }, (_, index): FeatureGroup => {
      const path = `BP/${random(90)}/${index}.json`
      const kind = kinds[random(kinds.length)]!
      return {
        seedPath: path,
        seedIdentifier: `${random(2) ? 'demo' : 'Demo'}:thing_${random(40)}`,
        members: [{ path, kind, role: 'seed', identifiers: [] }]
      }
    })
    const features = buildFeatureGroups(groups, resolve)
    expect(features).toHaveLength(600)
    for (let index = 1; index < features.length; index++) {
      const [a, b] = [features[index - 1]!, features[index]!]
      expect(
        collator.compare(a.category, b.category) ||
          collator.compare(a.label, b.label) ||
          collator.compare(a.seedPath!, b.seedPath!)
      ).toBeLessThanOrEqual(0)
    }
  })

  it('finds the features of a file and only looks at the views of the one that shows', () => {
    let resolved = 0
    const features = buildFeatureGroups([entity('fox'), entity('cow'), entity('pig')], (...of) => {
      resolved++
      return testFeatureView(...of)
    })
    // The category of the seeds, which are all of one kind.
    expect(resolved).toBe(1)
    const index = indexFeatures(features)
    const labels = (path: string) => featuresAt(index, path).map(({ label }) => label)
    expect(labels('RP/entity/cow.json')).toEqual(['demo:cow'])
    expect(labels('RP/textures/shared.png')).toEqual(['demo:cow', 'demo:fox', 'demo:pig'])
    expect(labels('RP/none.png')).toEqual([])
    expect(features[0]!.memberViews.size).toBe(3)
    expect(resolved).toBe(4)
  })

  it('keeps separate identifiers at the same seed path distinct', () => {
    const first = entity('cow')
    const second = { ...first, seedIdentifier: 'demo:other-cow' }
    const features = buildFeatureGroups([first, second])
    expect(features.map(feature => feature.label)).toEqual(['demo:cow', 'demo:other-cow'])
    expect(new Set(features.map(feature => feature.key)).size).toBe(2)
  })

  it('selects an explicit seed path before role and falls back to seed identifiers and filenames', () => {
    const group: FeatureGroup = {
      seedPath: 'RP/entity/cow.json',
      members: [
        { path: 'BP/cow.json', kind: 'entity', role: 'seed', identifiers: ['demo:behavior'] },
        {
          path: 'RP/entity/cow.json',
          kind: 'clientEntity',
          role: 'connected',
          identifiers: ['demo:client']
        }
      ]
    }
    expect(buildFeatureGroups([group])[0]).toMatchObject({
      kind: 'clientEntity',
      seedPath: 'RP/entity/cow.json',
      label: 'demo:client'
    })
    expect(
      buildFeatureGroups([
        {
          members: [
            { path: 'shared/first.json', kind: 'file', role: 'asset', identifiers: [] },
            { path: 'custom/seed.json', kind: 'customDefinition', role: 'seed', identifiers: [] }
          ]
        }
      ])[0]
    ).toMatchObject({
      kind: 'customDefinition',
      seedPath: 'custom/seed.json',
      label: 'seed.json',
      category: 'Files'
    })
    expect(
      buildFeatureGroups([
        { members: [{ path: 'custom/first.json', kind: '', role: 'asset', identifiers: [] }] }
      ])[0]
    ).toMatchObject({ kind: 'file', seedPath: 'custom/first.json', label: 'first.json' })
    expect(buildFeatureGroups([{ members: [] }])).toEqual([])
  })

  it('deduplicates member paths before metadata group counts and retains imported role metadata', () => {
    const input = entity('cow')
    input.members.push(
      { path: 'shared/first.json', kind: 'file', role: 'imported', identifiers: [] },
      { path: 'shared/second.png', kind: 'texture', role: 'imported', identifiers: [] },
      { path: 'shared/first.json', kind: 'file', role: 'imported', identifiers: [] }
    )
    const feature = buildFeatureGroups([input], testFeatureView)[0]!
    expect(feature.paths).toHaveLength(5)
    expect(new Set(feature.paths).size).toBe(5)
    const first = feature.memberViews.get('shared/first.json')!
    const second = feature.memberViews.get('shared/second.png')!
    expect(first).toMatchObject({
      label: 'Imported',
      folderLabel: 'Imported Files',
      showFileName: true
    })
    expect(second).toMatchObject({
      group: first.group,
      label: 'Imported',
      folderLabel: 'Imported Files',
      showFileName: true
    })
    expect(memberGroupCounts(feature.memberViews).get(first.group)).toBe(2)
    expect(feature.members.find(member => member.path === 'shared/second.png')?.kind).toBe(
      'texture'
    )
  })

  it('groups different native kinds sharing metadata identity while preserving each kind', () => {
    const input = entity('cow')
    input.members.push(
      {
        path: 'BP/animations/behavior.animation.json',
        kind: 'animation',
        role: 'connected',
        identifiers: []
      },
      {
        path: 'RP/animations/client.animation.json',
        kind: 'clientAnimation',
        role: 'connected',
        identifiers: []
      }
    )
    const feature = buildFeatureGroups([input], testFeatureView)[0]!
    const behavior = feature.memberViews.get('BP/animations/behavior.animation.json')!
    const client = feature.memberViews.get('RP/animations/client.animation.json')!
    expect(behavior).toMatchObject({ group: client.group, folderLabel: 'Animations' })
    expect(memberGroupCounts(feature.memberViews).get(behavior.group)).toBe(2)
    expect(feature.members.slice(-2).map(member => member.kind)).toEqual([
      'animation',
      'clientAnimation'
    ])
  })

  it('uses injected metadata for a new kind, unknown kinds and filename visibility', () => {
    const resolve = createFeatureViewResolver({
      fallback,
      roles: {},
      fileTypes: { newGadget: gadget }
    })
    const input: FeatureGroup = {
      seedPath: 'custom/gadget.json',
      members: [
        { path: 'custom/gadget.json', kind: 'newGadget', role: 'seed', identifiers: [] },
        { path: 'custom/unknown.data', kind: 'unregistered', role: 'asset', identifiers: [] }
      ]
    }
    const feature = buildFeatureGroups([input], resolve)[0]!
    expect(feature).toMatchObject({ category: 'New Gadgets', kind: 'newGadget' })
    expect(feature.memberViews.get('custom/gadget.json')).toEqual(gadget)
    expect(feature.memberViews.get('custom/unknown.data')).toEqual(fallback)
    const verbose = createFeatureViewResolver({
      fallback,
      roles: {},
      fileTypes: { newGadget: { ...gadget, showFileName: true } }
    })
    expect(
      buildFeatureGroups([input], verbose)[0]?.memberViews.get('custom/gadget.json')?.showFileName
    ).toBe(true)
  })

  it('keeps metadata group identities and feature keys stable when displayed labels change', () => {
    const input: FeatureGroup = {
      seedPath: 'custom/one.json',
      members: [
        { path: 'custom/one.json', kind: 'newGadget', role: 'seed', identifiers: [] },
        { path: 'custom/two.json', kind: 'otherGadget', role: 'connected', identifiers: [] }
      ]
    }
    const resolve = (view: FeatureViewPresentation) =>
      createFeatureViewResolver({
        fallback,
        roles: {},
        fileTypes: { newGadget: view, otherGadget: view }
      })
    const original = buildFeatureGroups([input], resolve(gadget))[0]!
    const renamed = buildFeatureGroups(
      [input],
      resolve({ ...gadget, label: 'Device', folderLabel: 'Devices' })
    )[0]!
    expect(renamed.key).toBe(original.key)
    expect(memberGroupCounts(renamed.memberViews)).toEqual(memberGroupCounts(original.memberViews))
    expect(memberGroupCounts(renamed.memberViews).get('gadget')).toBe(2)
    expect(renamed.memberViews.get('custom/two.json')).toMatchObject({
      group: 'gadget',
      label: 'Device',
      folderLabel: 'Devices'
    })
  })

  it('keeps distinct metadata groups separate when their displayed labels are identical', () => {
    const first = { ...gadget, group: 'first' }
    const second = { ...gadget, group: 'second' }
    const resolve = createFeatureViewResolver({
      fallback,
      roles: {},
      fileTypes: { firstWidget: first, secondWidget: second }
    })
    const input: FeatureGroup = {
      seedPath: 'custom/first.json',
      members: [
        { path: 'custom/first.json', kind: 'firstWidget', role: 'seed', identifiers: [] },
        {
          path: 'custom/first-extra.json',
          kind: 'firstWidget',
          role: 'connected',
          identifiers: []
        },
        { path: 'custom/second.json', kind: 'secondWidget', role: 'connected', identifiers: [] },
        {
          path: 'custom/second-extra.json',
          kind: 'secondWidget',
          role: 'connected',
          identifiers: []
        }
      ]
    }
    const feature = buildFeatureGroups([input], resolve)[0]!
    expect([...memberGroupCounts(feature.memberViews)]).toEqual([
      ['first', 2],
      ['second', 2]
    ])
    expect(feature.memberViews.get('custom/first.json')?.label).toBe(
      feature.memberViews.get('custom/second.json')?.label
    )
    expect(feature.memberViews.get('custom/first.json')?.group).not.toBe(
      feature.memberViews.get('custom/second.json')?.group
    )
  })
})
