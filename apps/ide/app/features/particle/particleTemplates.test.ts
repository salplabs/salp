import { onTexts } from '@salpland/json-source/testing'
import Ajv2020 from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { ParticleRuntime } from '@salpland/particle-renderer'
import * as jsonSource from '@salpland/json-source'
import templates from '../../../../../crates/bedrock/bedrock_data/studio/particle/templates.json'
import templatesSchema from '../../../../../crates/bedrock/bedrock_data/studio/particle/schemas/templates.schema.json'
import { DEFAULT_PARTICLE_PREVIEW_SETTINGS } from '@salpland/editor-particle'
import * as particleEditor from '@salpland/editor-particle'
import { parseParticleDocument } from '@salpland/particle-renderer/core'
import { Group } from '@salpland/scene'
import { createParticleStageRun } from './runtime/particleStageScene'
import {
  PARTICLE_MATERIALS,
  PARTICLE_SPRITE_LAYOUT,
  PARTICLE_TEMPLATES,
  type ParticleStudioTemplate
} from './particleStudioData'

const { jsoncNodeValue } = onTexts(jsonSource)
const { applyParticleEffectEdit } = onTexts(particleEditor)

const applyParticleTemplate = (source: string, template: ParticleStudioTemplate, texture: string) =>
  applyParticleEffectEdit(source, {
    kind: 'template',
    template,
    texture,
    mode: template.sprite.mode,
    layout: PARTICLE_SPRITE_LAYOUT
  })

const base = `{
  // Kept: identifier and events belong to the file, not the template.
  "format_version": "1.10.0",
  "particle_effect": {
    "description": { "identifier": "demo:keep", "basic_render_parameters": { "material": "particles_opaque", "texture": "textures/old" } },
    "events": { "pop": { "expression": "v.x = 1;" } },
    "components": { "minecraft:emitter_rate_manual": { "max_particles": 3 }, "minecraft:emitter_shape_point": {} }
  }
}`

describe('Particle Studio templates', () => {
  it('validates the catalog and references real sprites and materials', () => {
    const validate = new Ajv2020({ allErrors: true }).compile(templatesSchema)
    expect(validate(templates), JSON.stringify(validate.errors)).toBe(true)
    expect(new Set(PARTICLE_TEMPLATES.map(template => template.value)).size).toBe(
      PARTICLE_TEMPLATES.length
    )
    for (const template of PARTICLE_TEMPLATES)
      expect(PARTICLE_MATERIALS.map(entry => entry.value)).toContain(template.material)
  })

  it.each(['{}', '{\n  // Keep this file note.\n}'])(
    'initializes the required version when starting from %s',
    source => {
      const template = PARTICLE_TEMPLATES[0]!
      const next = applyParticleTemplate(source, template, 'textures/particle/demo')!
      expect(jsoncNodeValue(next, '/format_version')).toBe('1.10.0')
      expect(jsoncNodeValue(next, '/particle_effect/components')).toBeDefined()
      if (source.includes('//')) expect(next).toContain('// Keep this file note.')
    }
  )

  it.each(['1.10.0', '1.19.20', null])(
    'keeps an explicitly authored format version %s',
    version => {
      const template = PARTICLE_TEMPLATES[0]!
      const source =
        '{\n  // Keep the authored version.\n  "format_version": ' +
        JSON.stringify(version) +
        ',\n  "custom": { "keep": true }\n}'
      const next = applyParticleTemplate(source, template, 'textures/particle/demo')!
      expect(jsoncNodeValue(next, '/format_version')).toEqual(version)
      expect(jsoncNodeValue(next, '/custom')).toEqual({ keep: true })
      expect(next).toContain('// Keep the authored version.')
    }
  )

  it('replaces components while keeping identifier, events and comments outside the components', () => {
    const template = PARTICLE_TEMPLATES[0]!
    const next = applyParticleTemplate(base, template, 'textures/particle/demo_smoke')!
    expect(next).toContain('// Kept: identifier and events')
    const parsed = JSON.parse(next.replace(/^\s*\/\/.*$/m, '')).particle_effect
    expect(parsed.description.identifier).toBe('demo:keep')
    expect(parsed.description.basic_render_parameters).toEqual({
      material: template.material,
      texture: 'textures/particle/demo_smoke'
    })
    expect(parsed.events).toEqual({ pop: { expression: 'v.x = 1;' } })
    expect(parsed.components['minecraft:emitter_rate_manual']).toBeUndefined()
    expect(parsed.components['minecraft:particle_appearance_billboard'].uv.flipbook).toBeDefined()
  })

  it.each(PARTICLE_TEMPLATES.map(template => [template.value, template] as const))(
    '%s simulates without warnings',
    async (_, template) => {
      const next = applyParticleTemplate(base, template, 'textures/particle/demo')!
      const source = JSON.parse(next.replace(/^\s*\/\/.*$/m, ''))
      // Attached and moving as the gallery plays it.
      const run = createParticleStageRun({
        ...DEFAULT_PARTICLE_PREVIEW_SETTINGS,
        ...template.preview
      })
      const runtime = new ParticleRuntime({ ...run.runtime, maxSubSteps: 200 })
      const instance = await runtime.loadEffect(
        { path: 'RP/particles/demo.json', source },
        run.instance(parseParticleDocument(source), new Group())
      )
      runtime.advance(0.5)
      expect(instance.particles.length, template.value).toBeGreaterThan(0)
      expect(
        instance.diagnostics.filter(
          entry => entry.severity !== 'info' && entry.code !== 'texture-missing'
        )
      ).toEqual([])
      runtime.dispose()
    }
  )
})
