import { onTexts } from '@salplabs/json-source/testing'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { childPointer } from '@salplabs/json-source'
import * as jsonSource from '@salplabs/json-source'
import { normalizeMolangExpressions } from '@salplabs/molang/json'
import { describe, expect, it } from 'vite-plus/test'
import {
  particleField,
  particleValueContext,
  particleValueEdit,
  readParticleEffect,
  readParticleValue,
  writeParticleValue,
  type ParticleValue
} from '@salplabs/editor-particle'
import * as particleEditor from '@salplabs/editor-particle'

const { jsoncNodeValue } = onTexts(jsonSource)
const { applyParticleEffectEdit } = onTexts(particleEditor)

/**
 * Runs over a folder of real particle files, such as `resource_pack/particles`
 * of Mojang's bedrock-samples. The files are not ours to bundle
 * (docs/catalog-policy.md), so the folder comes from the environment.
 */
const folder = process.env.SALP_PARTICLE_CORPUS

/** Every number or Molang string below `components`, with its pointer. */
function values(node: unknown, pointer: string, into: [string, unknown][] = []) {
  if (typeof node === 'number' || typeof node === 'string') into.push([pointer, node])
  else if (node && typeof node === 'object')
    for (const [key, child] of Object.entries(node)) values(child, childPointer(pointer, key), into)
  return into
}

const COMPONENTS = '/particle_effect/components'

function changed(value: ParticleValue): ParticleValue | null {
  if (value.kind === 'fixed') return { ...value, value: value.value + 1 }
  if (value.kind === 'random') return { ...value, max: value.max + 1 }
  if (value.kind === 'life') return { ...value, to: value.to + 1 }
  return null
}

describe.skipIf(!folder)('real particle files', () => {
  const files = folder
    ? (readdirSync(folder, { recursive: true }) as string[]).filter(name => name.endsWith('.json'))
    : []
  it.each(files)('%s', name => {
    const text = readFileSync(join(folder!, name), 'utf8')
    const parsed = jsoncNodeValue(text, '')
    const source = normalizeMolangExpressions(parsed) as Record<string, unknown>
    const before = JSON.stringify(parsed)
    const effect = readParticleEffect(parsed)
    expect(effect.identifier).toBeTruthy()
    expect(effect.unknownComponents).toEqual([])
    for (const section of effect.sections) expect(section.summary).toBeTruthy()

    const context = particleValueContext(source)
    for (const [pointer, authored] of values(
      (source.particle_effect as { components: unknown }).components,
      COMPONENTS
    )) {
      const field = particleField(pointer)
      const read = readParticleValue(authored, context, field.reads)
      if (!read) continue
      const { value } = read
      if (value.kind === 'molang') {
        expect(writeParticleValue(value)).toBe(authored)
        continue
      }
      const next = applyParticleEffectEdit(
        text,
        particleValueEdit(source, pointer, field, read, changed(value)!)
      )!
      // Only the edited value may differ. A curve edit changes the curve instead.
      const differing = differences(parsed, jsoncNodeValue(next, ''))
      expect(differing.length, pointer).toBeGreaterThan(0)
      for (const path of differing)
        expect(
          path === pointer ||
            path.startsWith(`${pointer}/`) ||
            path.startsWith('/particle_effect/curves/')
        ).toBe(true)
    }
    expect(JSON.stringify(parsed)).toBe(before)
  })
})

function differences(left: unknown, right: unknown, pointer = ''): string[] {
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)])
    return [...keys].flatMap(key =>
      differences(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
        childPointer(pointer, key)
      )
    )
  }
  return Object.is(left, right) ? [] : [pointer]
}
