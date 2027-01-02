import { createMemo, createSignal, onCleanup } from '@solidjs/signals'
import { Cell } from '~/shared/cell'
import type { ParticleEffectEdit } from '@salplabs/editor-particle'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import { isNotFound } from '~/files/notFound'
import { resolveParticleAssets } from '../previewAssets'
import {
  PARTICLE_SPRITE_LAYOUT,
  type ParticleStudioSprite,
  type ParticleStudioTemplate
} from '../particleStudioData'
import {
  spriteTextureBytes,
  spriteTexturePathForParticle,
  textureCandidatesFromProjectFiles,
  textureReferenceForProjectPath
} from '../particleSpriteTexture'
import type { ParticleDocument } from './particleDocument'
import type { ParticleScenario } from './particleScenario'
import type { ParticleTransport } from './particleTransport'

export const TEXTURE_POINTER = '/particle_effect/description/basic_render_parameters/texture'
const IDENTIFIER_POINTER = '/particle_effect/description/identifier'

/** The effect's texture: where it resolves, project candidates, and bundled sprites. */
export function createParticleAssets(options: {
  path: () => string
  context: () => ParticlePreviewContext | null
  document: ParticleDocument
  transport: ParticleTransport
  updateSetting: ParticleScenario['updateSetting']
}) {
  const [candidates, setCandidates] = createSignal<Array<{ label: string; value: string }>>([])
  /** Names of the materials the project's `.material` files define. */
  const [materials, setMaterials] = createSignal<string[]>([])
  const applying = new Cell(false)
  const recipePath = createMemo(options.path)
  const recipeContext = createMemo(options.context)
  const recipe = createMemo(() => {
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    return { path: recipePath(), context: recipeContext(), signal: controller.signal }
  })

  async function refreshTexturePath() {
    const { path, context, signal } = recipe()
    if (!context) return
    const { texturePath } = await resolveParticleAssets(context, path)
    if (!signal.aborted) options.transport.setTexturePath(texturePath)
  }

  async function refreshCandidates() {
    const context = options.context()
    try {
      setCandidates(
        context?.listFiles
          ? textureCandidatesFromProjectFiles(
              await context.listFiles(),
              context.packRoots?.().resourcePack
            )
          : []
      )
    } catch {
      setCandidates([])
    }
  }

  async function refreshMaterials() {
    try {
      const names = await options.context()?.requestLightningCacheData({
        fileType: 'material',
        cacheKey: 'identifier'
      })
      setMaterials(Array.isArray(names) ? names : [])
    } catch {
      setMaterials([])
    }
  }

  /** Copy a bundled sprite into the project unless a (possibly edited) copy exists. */
  async function ensureSprite(
    sprite: ParticleStudioSprite,
    path: string,
    { context, signal }: ReturnType<typeof recipe>
  ) {
    if (!context) throw new Error('This project cannot store textures.')
    try {
      await context.readBytes(path)
      return
    } catch (cause) {
      if (!isNotFound(cause)) throw cause
    }
    if (!context.writeBytes)
      throw new Error(
        'This project cannot create the selected texture. Your particle has not changed.'
      )
    if (signal.aborted) return
    const bytes = await spriteTextureBytes(sprite)
    if (signal.aborted) return
    await context.writeBytes(path, bytes)
    context.assetStore?.invalidateAsset(path)
  }

  async function applyWithSprite(
    sprite: ParticleStudioSprite,
    edit: (texture: string) => ParticleEffectEdit
  ): Promise<boolean> {
    if (applying.now || !options.document.editable()) return false
    const target = recipe()
    const { signal } = target
    applying.set(true)
    try {
      const pack = target.context?.packRoots?.().resourcePack
      const path = spriteTexturePathForParticle(target.path, sprite.value, pack)
      await ensureSprite(sprite, path, target)
      if (signal.aborted) return false
      const committed = await options.document.edit(
        edit(textureReferenceForProjectPath(path, pack))
      )
      if (signal.aborted) return false
      if (committed) options.transport.setTexturePath(path)
      return committed
    } catch (error) {
      if (!signal.aborted)
        options.document.setEditError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      applying.set(false)
    }
  }

  const applySprite = (sprite: ParticleStudioSprite) =>
    applyWithSprite(sprite, texture => ({
      kind: 'sprite',
      texture,
      mode: sprite.mode,
      layout: PARTICLE_SPRITE_LAYOUT
    }))

  /** The file's own identifier, or one from its name while it has none. */
  const identifier = () =>
    options.document.effect()?.identifier ??
    `${options.context()?.projectNamespace?.() ?? 'custom'}:${options
      .path()
      .slice(options.path().lastIndexOf('/') + 1)
      .replace(/(?:\.particle)?\.json$/i, '')}`

  async function applyTemplate(template: ParticleStudioTemplate) {
    const committed = await applyWithSprite(template.sprite, texture => ({
      kind: 'batch',
      edits: [
        { kind: 'set', pointer: IDENTIFIER_POINTER, value: identifier() },
        {
          kind: 'template',
          template,
          texture,
          mode: template.sprite.mode,
          layout: PARTICLE_SPRITE_LAYOUT
        }
      ]
    }))
    if (committed) {
      const { parentMode, movement } = template.preview ?? {}
      if (parentMode) options.updateSetting('parentMode', parentMode)
      if (movement) options.updateSetting('movement', movement)
      await play()
    }
    return committed
  }

  async function play() {
    await options.transport.reset()
    if (!options.transport.playing()) await options.transport.toggle()
  }

  /** The release's own effects, by file name. */
  async function vanillaEffects(): Promise<{ label: string; value: string }[]> {
    const paths = (await options.context()?.listVanilla?.('resource_pack/particles')) ?? []
    return paths
      .filter(path => path.endsWith('.json'))
      .map(path => ({
        label: path
          .slice(path.lastIndexOf('/') + 1)
          .replace(/(?:\.particle)?\.json$/, '')
          .replaceAll('_', ' '),
        value: path
      }))
      .sort((left, right) => left.label.localeCompare(right.label))
  }

  /** Fill this file with a copy of another effect; only the identifier stays. */
  async function copyEffect(path: string): Promise<boolean> {
    const { context, signal } = recipe()
    if (!context || applying.now || !options.document.editable()) return false
    applying.set(true)
    try {
      const copied = (await context.parseJsonc(await context.readText(path))) as {
        format_version?: unknown
        particle_effect?: { description?: object }
      } | null
      if (signal.aborted) return false
      if (!copied?.particle_effect) throw new Error('This file has no particle effect to copy.')
      const committed = await options.document.edit({
        kind: 'batch',
        edits: [
          { kind: 'set', pointer: '/format_version', value: copied.format_version ?? '1.10.0' },
          {
            kind: 'set',
            pointer: '/particle_effect',
            value: {
              ...copied.particle_effect,
              description: { ...copied.particle_effect.description, identifier: identifier() }
            }
          }
        ]
      })
      if (!committed || signal.aborted) return false
      await refreshTexturePath()
      if (signal.aborted) return false
      await play()
      return !signal.aborted
    } catch (error) {
      if (!signal.aborted)
        options.document.setEditError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      applying.set(false)
    }
  }

  const chooseTexture = (reference: string) => options.document.write(TEXTURE_POINTER, reference)

  return {
    candidates,
    materials,
    applying: () => applying.value,
    refreshTexturePath,
    refreshCandidates,
    refreshMaterials,
    applySprite,
    applyTemplate,
    vanillaEffects,
    copyEffect,
    chooseTexture
  }
}
