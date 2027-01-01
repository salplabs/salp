import { editJsonc, Jsonc } from '@salplabs/json-source'
import type { Accessor, Setter } from '@solidjs/signals'
import type { EntityState } from '@salplabs/model-viewer/core'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { blockStates } from '../blockPreview'
import {
  entityShortId,
  locomotionTemplate,
  variantSkinsTemplate,
  type EntityTemplate,
  type TemplateResult
} from '../entityTemplates'
import { modelPreviewSeedKindForPath } from '../modelKinds'
import {
  blockGeometrySetupPlan,
  blockSetupPlan,
  blockTextureEdit,
  linkBlockGeometryEdit,
  terrainTextureEdit,
  terrainTexturePath,
  type BlockSetupOptions
} from '../blockSetup'
import {
  attachableSetupPlan,
  entityIdentifier,
  entitySetupPlan,
  freePath,
  geometrySetupPlan,
  linkAnimationEdit,
  linkGeometryEdit,
  linkRenderControllerEdit,
  linkTextureEdit,
  newPartBase,
  newPartPath,
  newPartPlan,
  resourcePackOf,
  textureReference,
  type AttachableSetupOptions,
  type EntitySetupOptions,
  type NewPartKind,
  type SetupTaken
} from '../modelSetup'
import type { createStudioFileHistory, StudioFileChange } from '../studioFileHistory'

/** File types the studio links into an entity, as the index names them. */
type SetupFileType =
  | 'clientAnimation'
  | 'clientAnimationController'
  | 'renderController'
  | 'geometry'
  | 'item'
  | 'entity'
  | 'clientEntity'
  | 'attachable'
  | 'block'
  | 'particle'
  | 'soundDefinition'
/** The index's file type for each kind of part an entity links. */
export const PART_FILE_TYPES: Record<NewPartKind, SetupFileType> = {
  animation: 'clientAnimation',
  animationController: 'clientAnimationController',
  renderController: 'renderController'
}

/** What the setup commands read and reload; the preview panel owns it. */
type Bindings = {
  path: () => string
  context: () => ModelPreviewContext | null
  geometryId: () => string | undefined
  entityState: () => EntityState | null
  entityOwnerPath: Accessor<string | null>
  setEntityOwnerPath: Setter<string | null>
  ownerTextureFiles: Accessor<string[]>
  setOwnerTextureFiles: Setter<string[]>
  fileHistory: ReturnType<typeof createStudioFileHistory>
  /** The project's own copy of a file, never vanilla's at the same pack path. */
  readOwnText: (context: ModelPreviewContext, path: string) => Promise<string>
  ownFileExists: (context: ModelPreviewContext, path: string) => Promise<boolean>
  reloadEntity: () => Promise<void>
  reloadBlock: () => Promise<void>
  reloadOwner: () => Promise<void>
  editEntity: (change: (file: Jsonc) => Jsonc | null) => Promise<string | null>
  renderControllerToEdit: (id: string) => Promise<{ path: string } | { error: string }>
}

/**
 * What Model Studio adds to a project: the owner of a geometry nothing shows
 * (entity, attachable or block), geometries and textures, and an entity's new
 * animations, controllers and templates. Each writes one undo step.
 */
export function createSetupCommands(bindings: Bindings) {
  /**
   * Plan a setup whose new files and identifiers clash with none the project
   * has: plan against the listed files, then check the planned ones (the
   * listing can lag a write) and plan again around any that exist.
   */
  async function planFree<P extends object>(
    build: (taken: SetupTaken) => P | { error: string },
    created: (plan: P) => (string | null)[],
    idTypes: SetupFileType[] = []
  ): Promise<P | { error: string }> {
    const context = bindings.context()
    const [files, found] = await Promise.all([
      Promise.resolve(context?.listFiles?.() ?? []).catch(() => [] as string[]),
      Promise.all(idTypes.map(type => commands.identifiersOf(type)))
    ])
    const listed = new Set<string>(files)
    const ids = new Set(found.flat())
    const present = (path: string) =>
      context ? bindings.ownFileExists(context, path) : Promise.resolve(false)
    for (let attempt = 0; attempt < 8; attempt++) {
      const plan = build({ exists: path => listed.has(path), taken: id => ids.has(id) })
      if ('error' in plan) return plan
      const paths = created(plan as P).filter((path): path is string => !!path)
      const clashes = (
        await Promise.all(paths.map(async path => ((await present(path)) ? path : null)))
      ).filter((path): path is string => !!path)
      if (!clashes.length) return plan
      for (const path of clashes) listed.add(path)
    }
    return { error: 'No free file names for the new files; nothing was written.' }
  }

  /**
   * A block's new texture: saved under `textures/blocks`, named in
   * `terrain_texture.json` and drawn on every face through the block's
   * `minecraft:material_instances`; one undo step.
   */
  async function createBlockTexture(
    bytes: Uint8Array
  ): Promise<{ path: string } | { error: string }> {
    const context = bindings.context()
    if (!context?.writeText) return { error: 'This preview cannot change files.' }
    const readProject = (path: string) => bindings.readOwnText(context, path)
    const pack = resourcePackOf(bindings.path(), bindings.context()?.packRoots?.().resourcePack)
    try {
      const blockText = await readProject(bindings.path())
      const identifier = blockStates(await context.parseJsonc(blockText)).identifier ?? 'block'
      const base = entityShortId(identifier)
      const free = await planFree(
        ({ exists }) => ({ path: freePath(`${pack}/textures/blocks/${base}.png`, exists!) }),
        plan => [plan.path]
      )
      if ('error' in free) return free
      const path = free.path
      const terrainPath = terrainTexturePath(pack)
      const terrainText = await readProject(terrainPath).catch(() => null)
      const terrain = terrainTextureEdit(terrainText, base, textureReference(path, pack))
      if ('error' in terrain) return terrain
      const blockAfter = editJsonc(blockText, file => blockTextureEdit(file, terrain.name))
      if (blockAfter === null) return { error: 'Only blocks with components take a texture.' }
      await bindings.fileHistory.writeAll([
        { path, before: null, after: bytes },
        { path: terrainPath, before: terrainText, after: terrain.text },
        { path: bindings.path(), before: blockText, after: blockAfter }
      ])
      await bindings.reloadBlock()
      return { path }
    } catch (cause) {
      return { error: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  const commands = {
    /**
     * Add a part from a template: new files, and the entity's (or its render
     * controller's) edits, are one undo step. Returns a reason it did
     * not fit, or null.
     */
    applyTemplate: async (template: EntityTemplate): Promise<string | null> => {
      const context = bindings.context()
      const owner = bindings.entityOwnerPath()
      if (!context?.writeText || !owner) return 'Nothing to add to here.'
      try {
        const entity = { path: owner, text: await context.readText(owner) }
        let result: TemplateResult
        if (template === 'locomotion')
          result = locomotionTemplate(entity, context.packRoots?.().resourcePack)
        else {
          const description = bindings.entityState()?.definition?.description as
            | { render_controllers?: unknown }
            | undefined
          const first = (
            Array.isArray(description?.render_controllers) ? description.render_controllers : []
          ).flatMap((entry: unknown) =>
            typeof entry === 'string'
              ? [entry]
              : entry && typeof entry === 'object'
                ? Object.keys(entry)
                : []
          )[0]
          if (!first) return 'This entity lists no render controller.'
          const target = await bindings.renderControllerToEdit(first)
          if ('error' in target) return target.error
          result = variantSkinsTemplate(
            entity,
            { path: target.path, text: await context.readText(target.path) },
            first
          )
        }
        if ('error' in result) return result.error
        await bindings.fileHistory.writeAll([
          ...result.edited,
          ...result.created.map(file => ({ path: file.path, before: null, after: file.text }))
        ])
        await bindings.reloadEntity()
        return null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    },
    /** The project's namespace, for the identifiers new parts start with. */
    projectNamespace: () => bindings.context()?.projectNamespace?.() ?? null,
    /** The resource pack folder new files for this model go into. */
    resourcePack: () =>
      resourcePackOf(
        bindings.entityOwnerPath() ?? bindings.path(),
        bindings.context()?.packRoots?.().resourcePack
      ),
    /**
     * Every identifier of a kind the project and vanilla declare, for linking
     * an existing animation, controller, render controller or geometry.
     */
    identifiersOf: async (fileType: SetupFileType): Promise<string[]> => {
      const context = bindings.context()
      if (!context) return []
      const values = await context
        .requestLightningCacheData({ fileType, cacheKey: 'identifier' })
        .catch(() => [] as string[])
      return Array.isArray(values) ? [...new Set(values)].sort() : []
    },
    /** The item texture names `item_texture.json` declares, in the project and vanilla. */
    itemTextureNames: async (): Promise<string[]> => {
      const values = await bindings
        .context()
        ?.requestLightningCacheData({ fileType: 'itemTexture', cacheKey: 'texture' })
        .catch(() => [] as string[])
      return Array.isArray(values) ? [...new Set(values)].sort() : []
    },
    /**
     * Give a geometry nothing shows a client entity (and the files it asks
     * for) in one undo step; the studio shows it as the geometry's owner at
     * once. `textureBytes` is the PNG for the entity's new texture.
     */
    setupEntity: async (
      options: Omit<EntitySetupOptions, 'pack' | 'texture'> & { textureBytes: Uint8Array | null }
    ): Promise<{ entityPath: string; texturePath: string | null } | { error: string }> => {
      const context = bindings.context()
      if (!context?.writeText) return { error: 'This preview cannot change files.' }
      if ((await commands.identifiersOf('clientEntity')).includes(options.identifier))
        return { error: `${options.identifier} has a client entity already.` }
      const plan = await planFree(
        taken =>
          entitySetupPlan({
            ...options,
            ...taken,
            pack: commands.resourcePack(),
            texture: !!options.textureBytes
          }),
        plan => [...plan.created.map(file => file.path), plan.texturePath],
        ['clientAnimation']
      )
      if ('error' in plan) return plan
      try {
        await bindings.fileHistory.writeAll([
          ...plan.created.map(file => ({ path: file.path, before: null, after: file.text })),
          ...(plan.texturePath && options.textureBytes
            ? [{ path: plan.texturePath, before: null, after: options.textureBytes }]
            : [])
        ])
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
      // The index may not know the new entity yet: it owns this geometry from now on.
      bindings.setEntityOwnerPath(plan.entityPath)
      bindings.setOwnerTextureFiles(plan.texturePath ? [plan.texturePath] : [])
      await bindings.reloadEntity()
      return { entityPath: plan.entityPath, texturePath: plan.texturePath }
    },
    /**
     * Identifiers a new owner of `kind` could take: behavior pack entities
     * without a client entity, items without an attachable, and blocks (which
     * then draw the model).
     */
    setupSuggestions: async (kind: 'entity' | 'attachable' | 'block'): Promise<string[]> => {
      // Only attachables may restyle the game's own (minecraft:) identifiers.
      const own = (ids: string[]) =>
        kind === 'attachable' ? ids : ids.filter(id => !id.startsWith('minecraft:'))
      if (kind === 'block') return own(await commands.identifiersOf('block'))
      const [ids, shown] = await Promise.all(
        kind === 'entity'
          ? [commands.identifiersOf('entity'), commands.identifiersOf('clientEntity')]
          : [commands.identifiersOf('item'), commands.identifiersOf('attachable')]
      )
      const taken = new Set(shown)
      return own(ids.filter(id => !taken.has(id)))
    },
    /**
     * Give a geometry nothing shows an attachable that draws it on its item
     * (and that item, unless the project or vanilla has it) in one undo step.
     * The studio shows it as the geometry's owner at once and opens the
     * attachable, which shows it on a player.
     */
    setupAttachable: async (
      options: Omit<AttachableSetupOptions, 'pack' | 'texture' | 'itemPack'> & {
        item: boolean
        textureBytes: Uint8Array | null
      }
    ): Promise<
      | { attachablePath: string; texturePath: string | null; itemPath: string | null }
      | { error: string }
    > => {
      const context = bindings.context()
      if (!context?.writeText) return { error: 'This preview cannot change files.' }
      const known = options.item ? await commands.identifiersOf('item') : []
      const plan = await planFree(
        taken =>
          attachableSetupPlan({
            ...taken,
            identifier: options.identifier,
            geometryId: options.geometryId,
            pack: commands.resourcePack(),
            texture: !!options.textureBytes,
            itemPack:
              options.item && !known.includes(options.identifier) ? commands.behaviorPack() : null
          }),
        plan => [...plan.created.map(file => file.path), plan.texturePath]
      )
      if ('error' in plan) return plan
      try {
        await bindings.fileHistory.writeAll([
          ...plan.created.map(file => ({ path: file.path, before: null, after: file.text })),
          ...(plan.texturePath && options.textureBytes
            ? [{ path: plan.texturePath, before: null, after: options.textureBytes }]
            : [])
        ])
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
      // As for a new entity: the attachable owns this geometry from now on.
      bindings.setEntityOwnerPath(plan.attachablePath)
      bindings.setOwnerTextureFiles(plan.texturePath ? [plan.texturePath] : [])
      await bindings.reloadEntity()
      return {
        attachablePath: plan.attachablePath,
        texturePath: plan.texturePath,
        itemPath: plan.itemPath
      }
    },
    /** The behavior pack folder new blocks go into. */
    behaviorPack: () => bindings.context()?.packRoots?.().behaviorPack ?? 'BP',
    /** Whether the studio shows a block file (not an entity or bare geometry). */
    isBlockSeed: () => modelPreviewSeedKindForPath(bindings.path()) === 'block',
    /** The geometry a new model for this entity or block is named: the one it names, or one after it. */
    suggestGeometryId: async (): Promise<string> => {
      const context = bindings.context()
      const owner = bindings.entityOwnerPath() ?? bindings.path()
      const text = context ? await context.readText(owner).catch(() => null) : null
      if (!text) return 'geometry.model'
      const file = { path: owner, text }
      const plan = commands.isBlockSeed()
        ? blockGeometrySetupPlan(file, commands.resourcePack())
        : geometrySetupPlan(file, commands.resourcePack())
      return 'error' in plan ? 'geometry.model' : plan.geometryId
    },
    /**
     * Give a geometry nothing shows a block that draws it (in the behavior
     * pack) with its texture on every face, registered in
     * `terrain_texture.json`; one undo step. The studio then opens the block.
     */
    setupBlock: async (
      options: Pick<BlockSetupOptions, 'identifier' | 'geometryId'> & {
        textureBytes: Uint8Array | null
      }
    ): Promise<{ blockPath: string; texturePath: string | null } | { error: string }> => {
      const context = bindings.context()
      if (!context?.writeText) return { error: 'This preview cannot change files.' }
      const resourcePack = commands.resourcePack()
      const [terrainTexture, [found]] = await Promise.all([
        bindings.readOwnText(context, terrainTexturePath(resourcePack)).catch(() => null),
        context
          .requestLightningFind({
            fileType: 'block',
            cacheKey: 'identifier',
            matches: [options.identifier]
          })
          .catch(() => [] as string[])
      ])
      const existingText = found
        ? await bindings.readOwnText(context, found).catch(() => null)
        : null
      const plan = await planFree(
        taken =>
          blockSetupPlan({
            ...taken,
            existingBlock:
              found && existingText !== null ? { path: found, text: existingText } : null,
            identifier: options.identifier,
            geometryId: options.geometryId,
            behaviorPack: commands.behaviorPack(),
            resourcePack,
            texture: !!options.textureBytes,
            terrainTexture
          }),
        // terrain_texture.json is created only when the pack has none.
        plan => [
          ...('created' in plan ? plan.created : [])
            .map(file => file.path)
            .filter(path => path !== terrainTexturePath(resourcePack)),
          plan.texturePath
        ]
      )
      if ('error' in plan) return plan
      try {
        await bindings.fileHistory.writeAll([
          ...plan.edited,
          ...plan.created.map(file => ({ path: file.path, before: null, after: file.text })),
          ...(plan.texturePath && options.textureBytes
            ? [{ path: plan.texturePath, before: null, after: options.textureBytes }]
            : [])
        ])
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
      return { blockPath: plan.blockPath, texturePath: plan.texturePath }
    },
    /**
     * A new geometry for the entity that draws none, or the entity naming an
     * existing one (`existing`); one undo step. Returns the geometry's file
     * and identifier, for the studio to edit.
     */
    setupGeometry: async (
      geometryId: string | null,
      existing = false
    ): Promise<{ geometryPath: string; geometryId: string } | { error: string }> => {
      const context = bindings.context()
      const owner = bindings.entityOwnerPath() ?? bindings.path()
      if (!context?.writeText) return { error: 'This preview cannot change files.' }
      try {
        const entity = { path: owner, text: await context.readText(owner) }
        if (existing && geometryId) {
          const [path] = await context.requestLightningFind({
            fileType: 'geometry',
            cacheKey: 'identifier',
            matches: [geometryId]
          })
          if (!path) return { error: `No file declares ${geometryId}.` }
          const file = new Jsonc(entity.text)
          let after: Jsonc | null
          if (commands.isBlockSeed()) after = linkBlockGeometryEdit(file, geometryId)
          else {
            const linked = linkGeometryEdit(file, geometryId)
            if ('error' in linked) return linked
            after = linked.file
          }
          if (after === null) return { error: 'Only blocks with components take a geometry.' }
          await bindings.fileHistory.writeAll([
            { path: owner, before: entity.text, after: after.source }
          ])
          await bindings.reloadOwner()
          return { geometryPath: path, geometryId }
        }
        const pack = commands.resourcePack()
        const plan = await planFree(
          ({ exists }) =>
            commands.isBlockSeed()
              ? blockGeometrySetupPlan(entity, pack, geometryId, exists)
              : geometrySetupPlan(entity, pack, geometryId, exists),
          plan => [plan.geometryPath]
        )
        if ('error' in plan) return plan
        await bindings.fileHistory.writeAll([
          ...plan.edited,
          ...plan.created.map(file => ({ path: file.path, before: null, after: file.text }))
        ])
        await bindings.reloadOwner()
        return { geometryPath: plan.geometryPath, geometryId: plan.geometryId }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    },
    /**
     * Save a new texture (a UV template's PNG) beside the model's and, for an
     * entity, name it there; one undo step. Returns the texture's file.
     */
    createTexture: async (bytes: Uint8Array): Promise<{ path: string } | { error: string }> => {
      const context = bindings.context()
      if (!context?.writeBytes) return { error: 'This preview cannot save textures.' }
      if (commands.isBlockSeed()) return createBlockTexture(bytes)
      const owner = bindings.entityOwnerPath()
      const pack = commands.resourcePack()
      try {
        const ownerText = owner ? await context.readText(owner) : null
        const identifier = ownerText
          ? (
              bindings.entityState()?.definition?.description as
                | { identifier?: unknown }
                | undefined
            )?.identifier
          : null
        const base = entityShortId(
          typeof identifier === 'string'
            ? identifier
            : (bindings.geometryId() ?? 'texture').replace(/^geometry\./, '')
        )
        const free = await planFree(
          ({ exists }) => ({ path: freePath(`${pack}/textures/entity/${base}.png`, exists!) }),
          plan => [plan.path]
        )
        if ('error' in free) return free
        const path = free.path
        const changes: StudioFileChange[] = [{ path, before: null, after: bytes }]
        if (owner && ownerText !== null) {
          const linked = linkTextureEdit(new Jsonc(ownerText), textureReference(path, pack))
          if ('error' in linked) return linked
          changes.push({ path: owner, before: ownerText, after: linked.file.source })
        }
        await bindings.fileHistory.writeAll(changes)
        bindings.setOwnerTextureFiles([...new Set([...bindings.ownerTextureFiles(), path])])
        if (owner) await bindings.reloadEntity()
        return { path }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    },
    /**
     * Add a new animation, animation controller or render controller to the
     * entity, in its file for the kind; one undo step. Returns the new
     * identifier, its file and the entity's short name for it.
     */
    addPart: async (
      kind: NewPartKind
    ): Promise<{ id: string; path: string; name: string | null } | { error: string }> => {
      const context = bindings.context()
      const owner = bindings.entityOwnerPath()
      if (!context?.writeText || !owner) return { error: 'Set up an entity first.' }
      try {
        const entity = { path: owner, text: await context.readText(owner) }
        // The same identifier newPartPlan names the file after, so `existing` is that file.
        const identifier = entityIdentifier(new Jsonc(entity.text))
        if (!identifier) return { error: 'Only client entities and attachables take this.' }
        const pack = commands.resourcePack()
        const path = newPartPath(kind, pack, entityShortId(identifier))
        const existing = await bindings.readOwnText(context, path).catch(() => null)
        const fileType = PART_FILE_TYPES[kind]
        const known = new Set(await commands.identifiersOf(fileType))
        const plan = newPartPlan(kind, entity, pack, existing, id => known.has(id))
        if ('error' in plan) return plan
        await bindings.fileHistory.writeAll([
          ...plan.edited,
          ...plan.created.map(file => ({ path: file.path, before: null, after: file.text }))
        ])
        await bindings.reloadEntity()
        return { id: plan.id, path: plan.path, name: plan.name }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    },
    /**
     * Where `addPart` puts a new part of `kind` and the identifier it starts
     * from, or null without an entity identifier.
     */
    newPartTarget: (kind: NewPartKind): { path: string; base: string } | null => {
      const description = bindings.entityState()?.definition?.description
      const identifier =
        description && typeof description === 'object'
          ? (description as Record<string, unknown>).identifier
          : null
      if (typeof identifier !== 'string') return null
      const short = entityShortId(identifier)
      return {
        path: newPartPath(kind, commands.resourcePack(), short),
        base: newPartBase(kind, short)
      }
    },
    /** Use an existing animation, animation controller or render controller in the entity. */
    linkPart: async (kind: NewPartKind, id: string): Promise<string | null> =>
      bindings.editEntity(file => {
        if (kind === 'renderController') return linkRenderControllerEdit(file, id)
        const linked = linkAnimationEdit(file, id, { animate: kind === 'animationController' })
        return 'error' in linked ? null : linked.file
      })
  }
  return commands
}
