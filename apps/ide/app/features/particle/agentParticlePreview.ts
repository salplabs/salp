import { DataTexture, Group, RGBAFormat, UnsignedByteType } from 'three'
import { ParticleRuntime } from '@salpland/particle-renderer/three'
import { SeededRandom } from '@salpland/particle-renderer/core'
import { DEFAULT_PARTICLE_PREVIEW_SETTINGS, readParticleEffect } from '@salpland/editor-particle'
import type { ParticleRecipeReport, ParticleToolkit } from '~/workbench/agent/visualToolkit'
import { renderAgentFrames } from '~/shared/preview/agentPreviewRenderer'
import { releaseAll } from '~/workbench/resources/resourceOwnership'
import { parseJsonc } from '~/workbench/agent/jsonc'
import { resolveParticleDocument } from '../shared/particleDocuments'
import { createParticleStageRun } from './runtime/particleStageScene'

type Input = Parameters<ParticleToolkit['preview']>[0]

const PREVIEW_TEXTURE = '__agent_preview_texture__'

const TRIGGERS: Record<string, string> = {
  creation: 'starts',
  expiration: 'ends',
  timeline: 'at {}s',
  distance: 'after {} blocks',
  loopingDistance: 'every {} blocks',
  collision: 'hits a block'
}

/** What the studio's Recipe shows, in words. */
async function describe(input: Input, find: ReturnType<typeof linkedEffects>) {
  const effect = readParticleEffect(input.value)
  const report: ParticleRecipeReport = {
    identifier: effect.identifier,
    texture: effect.texture,
    material: effect.material,
    sections: Object.fromEntries(
      effect.sections
        .filter(section => section.present)
        .map(section => [section.id, section.summary])
    ),
    events: effect.events.map(event => ({
      name: event.name,
      defined: event.defined,
      when: event.triggers.map(
        trigger =>
          `${trigger.owner} ${TRIGGERS[trigger.when]!.replace('{}', String(trigger.at ?? '?'))}`
      ),
      does: event.actions.map(action =>
        action.kind === 'particle'
          ? `starts ${action.effect} (${action.type})`
          : action.kind === 'sound'
            ? `plays ${action.sound}`
            : `runs ${action.expression}`
      )
    })),
    linked: [],
    curves: effect.curves.map(({ name, type, input }) => ({ name, type, input })),
    unknownComponents: effect.unknownComponents
  }
  for (const reference of effect.chains)
    report.linked.push({
      effect: reference,
      path: (await find(reference, input.path))?.path ?? null
    })
  return report
}

/** Looks each linked effect up once, however many particles start it. */
function linkedEffects(sources: Input['sources']) {
  const found: { reference: string; document: ReturnType<typeof resolveParticleDocument> }[] = []
  return async (reference: string, sourcePath?: string) => {
    if (!sources) return null
    let entry = found.find(candidate => candidate.reference === reference)
    if (!entry) {
      const document = resolveParticleDocument(
        {
          readText: sources.readText,
          parseJsonc: async text => parseJsonc(text),
          requestLightningFind: sources.requestLightningFind
        },
        reference,
        sourcePath
      )
      found.push((entry = { reference, document }))
    }
    return entry.document
  }
}

export async function previewAgentParticle(input: Input) {
  const pixels = input.texture
  const texture = new DataTexture(
    pixels ? new Uint8Array(pixels.data) : new Uint8Array([255, 255, 255, 255]),
    pixels?.width ?? 1,
    pixels?.height ?? 1,
    RGBAFormat,
    UnsignedByteType
  )
  texture.needsUpdate = true
  const blank = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  blank.needsUpdate = true
  const find = linkedEffects(input.sources)
  const { world } = createParticleStageRun(DEFAULT_PARTICLE_PREVIEW_SETTINGS).runtime
  const root = new Group()
  let runtime: ParticleRuntime | undefined
  const counts: number[] = []
  const diagnostics: { code: string; message: string }[] = []
  try {
    const source = structuredClone(input.value)
    const effectSource = source.particle_effect as Record<string, unknown>
    const description = { ...((effectSource.description as Record<string, unknown>) ?? {}) }
    description.basic_render_parameters = {
      ...((description.basic_render_parameters as Record<string, unknown>) ?? {}),
      texture: PREVIEW_TEXTURE
    }
    effectSource.description = description
    if (!pixels)
      diagnostics.push({
        code: 'preview-texture-fallback',
        message:
          'No explicit texture supplied; using the isolated white fallback rather than resolving project texture aliases.'
      })
    const frames = await renderAgentFrames({
      root,
      isCurrent: input.isCurrent,
      frames: input.times.map(time => ({
        time,
        view: 'isometric',
        label: `seed ${input.seed} · ${time}s`
      })),
      afterCamera: camera => runtime?.setCamera(camera),
      async beforeFrame(time, camera) {
        // Restart each sample: adding a contact-sheet time cannot change another sample.
        runtime?.dispose()
        runtime?.renderRoot.removeFromParent()
        const random = new SeededRandom(input.seed)
        const number = (value: unknown) => Number(value) || 0
        const between = (low: unknown, high: unknown) =>
          number(low) + random.next() * (number(high) - number(low))
        const roll = (count: unknown, low: unknown, high: unknown, integer: boolean) => {
          let sum = 0
          const value = Number(count)
          const rolls = Number.isFinite(value) ? Math.min(1024, Math.max(0, Math.ceil(value))) : 0
          for (let index = 0; index < rolls; index++) {
            const value = between(low, high)
            sum += integer ? Math.floor(value + 0.5) : value
          }
          return sum
        }
        runtime = new ParticleRuntime({
          seed: input.seed,
          fixedStep: 1 / 60,
          maxSubSteps: 300,
          maxParticles: 256,
          molang: {
            variable: { ...input.variables },
            math: {
              random: between,
              random_integer: (low: unknown, high: unknown) => Math.floor(between(low, high) + 0.5),
              die_roll: (count: unknown, low: unknown, high: unknown) =>
                roll(count, low, high, false),
              die_roll_integer: (count: unknown, low: unknown, high: unknown) =>
                roll(count, low, high, true)
            }
          },
          world,
          assets: {
            // The supplied texture belongs to this effect; the ones it starts stay white.
            resolveTexture: reference => (reference === PREVIEW_TEXTURE ? texture : blank),
            resolveParticle: find
          }
        })
        root.add(runtime.renderRoot)
        runtime.setCamera(camera)
        await runtime.loadEffect({ path: input.path, source }, { retainOnCompletion: true })
        await runtime.seek(time, input.isCurrent)
        counts.push([...runtime.effects].reduce((sum, effect) => sum + effect.particles.length, 0))
        diagnostics.push(...runtime.diagnostics.map(({ code, message }) => ({ code, message })))
      }
    })
    const unique = [...new Map(diagnostics.map(item => [item.code + item.message, item])).values()]
    return {
      frames,
      counts,
      recipe: await describe(input, find),
      diagnostics: unique.slice(0, 40),
      diagnosticTotal: unique.length
    }
  } finally {
    releaseAll([
      { release: () => runtime?.dispose() },
      { release: () => texture.dispose() },
      { release: () => blank.dispose() }
    ])
  }
}
