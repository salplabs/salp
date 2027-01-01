import { EFFECT_TRACKS } from '@salplabs/editor-model'
import { childPointer, Jsonc, jsoncNodeLocation, jsoncNodeValue } from '@salplabs/json-source'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'
import { nameClipEdit, unnameClipEdit } from '../../entityTemplates'
import {
  firesEffect,
  isEffectKind,
  renameShortName,
  shortNameUsers,
  type EffectKind,
  type FileText,
  type ShortNameKind
} from '../../shortNameRename'
import type { FileEdits } from './fileEdits'
import type { PreviewOwner } from './owner'
import { definitionPath } from './projectFiles'
import type { PreviewHost } from './types'

/** The short names an entity gives its clips, effects, textures and controllers. */
export function createEntityNames(
  { props }: PreviewHost,
  { owner: { entityState, entityOwnerPath }, files }: { owner: PreviewOwner; files: FileEdits }
) {
  /**
   * Rename an effect's short name in the entity and wherever its clips and
   * animation controllers fire it. Refused when a vanilla definition, or one
   * another entity also uses, fires it: those would keep the old name.
   */
  async function renameEffect(
    kind: EffectKind,
    from: string,
    to: string,
    current: () => boolean
  ): Promise<string | null> {
    const context = props.context
    const owner = entityOwnerPath()
    if (!context?.writeText || !owner) return 'Nothing to rename here.'
    const track = EFFECT_TRACKS[kind]
    try {
      const entity = { path: owner, text: await context.readText(owner) }
      const ids = shortNameUsers(entity, kind)
      const definitions = new Map<string, FileText>()
      const users = new Set<string>()
      for (const id of ids) {
        const controller = id.startsWith('controller.')
        const path = await definitionPath(
          context,
          id,
          controller ? 'clientAnimationController' : 'clientAnimation'
        )
        if (!path) continue
        const file = definitions.get(path) ?? { path, text: await context.readText(path) }
        const root = jsoncNodeValue(
          new Jsonc(file.text),
          controller ? '/animation_controllers' : '/animations'
        )
        const definition = (root as Record<string, unknown> | undefined)?.[id]
        if (!firesEffect(definition, track, from)) continue
        if (path.startsWith('__vanilla__/'))
          return `Vanilla's ${id} fires ${from}; renaming it would leave that one firing the old name.`
        const others = (
          await context.requestLightningFindMultiple({
            fileTypes: ['clientEntity', 'attachable'],
            cacheKey: 'animationIdentifier',
            matches: [id],
            fetchAll: true
          })
        ).filter(user => user !== owner)
        if (others.length)
          return `${id} fires ${from} and is also used by ${others.join(', ')}; renaming would change them too.`
        definitions.set(path, file)
        users.add(id)
      }
      const changes = renameShortName(entity, [...definitions.values()], kind, from, to, users)
      if (!changes) return `"${to}" cannot replace "${from}" here.`
      if (!current()) return 'Project language analysis is not ready.'
      await files.fileHistory.writeAll(changes)
      await files.reloadEntity()
      return null
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause)
    }
  }

  /** The language service's rename of a short name, from its declaration in the owner. */
  async function shortNameRenamePlan(
    context: ModelPreviewContext,
    owner: string,
    kind: Exclude<ShortNameKind, EffectKind>,
    from: string,
    to: string
  ) {
    const text = await context.readText(owner)
    const file = new Jsonc(text)
    const declared = {
      animation: 'animations',
      texture: 'textures',
      geometry: 'geometry',
      material: 'materials'
    }[kind]
    const key = ['minecraft:client_entity', 'minecraft:attachable']
      .map(root =>
        jsoncNodeLocation(
          file,
          childPointer(
            childPointer(childPointer(childPointer('', root), 'description'), declared),
            from
          )
        )
      )
      .find(location => location?.keyEnd !== undefined)?.start
    if (key === undefined) return null
    // Inside the key, past its opening quote.
    const offset = key + 1
    const before = text.slice(0, offset)
    const line = before.split('\n').length - 1
    const character = offset - (before.lastIndexOf('\n') + 1)
    const changes = await context.requestRenamePlan!(owner, { line, character }, to)
    return changes.flatMap(change =>
      change.expectedSource === null
        ? []
        : [{ path: change.path, before: change.expectedSource, after: change.source }]
    )
  }

  return {
    /**
     * Rename one of the entity's short names in the entity and the controllers
     * it uses, as one undo step. Refused with a reason when a controller is
     * shared with another entity, the name is taken or a file cannot take it.
     */
    renameShortName: async (
      kind: ShortNameKind,
      from: string,
      to: string
    ): Promise<string | null> => {
      const context = props.context
      const owner = entityOwnerPath()
      const revision = context?.revision?.()
      const current = () =>
        props.context === context &&
        entityOwnerPath() === owner &&
        context?.indexReady?.() !== false &&
        context?.revision?.() === revision
      if (!current()) return 'Project language analysis is not ready.'
      if (isEffectKind(kind)) return renameEffect(kind, from, to, current)
      // Only the local animation rename accepts dots in a short name.
      const dottedAnimation = kind === 'animation' && to.includes('.')
      if (context?.requestRenamePlan && owner && !dottedAnimation) {
        try {
          const changes = await shortNameRenamePlan(context, owner, kind, from, to)
          if (!changes?.length) return `"${to}" cannot replace "${from}" here.`
          if (!current()) return 'Project language analysis is not ready.'
          await files.fileHistory.writeAll(changes)
          await files.reloadEntity()
          return null
        } catch (cause) {
          return cause instanceof Error ? cause.message : String(cause)
        }
      }
      if (!context?.writeText || !owner) return 'Nothing to rename here.'
      const fileType = kind === 'animation' ? 'clientAnimationController' : 'renderController'
      const ownerKey = kind === 'animation' ? 'animationIdentifier' : 'renderControllerIdentifier'
      try {
        const read = async (path: string): Promise<FileText> => ({
          path,
          text: await context.readText(path)
        })
        const entity = await read(owner)
        const ids = shortNameUsers(entity, kind)
        const paths = new Set<string>()
        for (const id of ids) {
          const users = await context.requestLightningFindMultiple({
            fileTypes: ['clientEntity', 'attachable'],
            cacheKey: ownerKey,
            matches: [id],
            fetchAll: true
          })

          const others = users.filter(path => path !== owner)
          if (others.length)
            return `${id} is also used by ${others.join(', ')}; rename there would change them too.`
          const path = await definitionPath(context, id, fileType)
          if (path && !path.startsWith('__vanilla__/')) paths.add(path)
        }
        const changes = renameShortName(
          entity,
          await Promise.all([...paths].map(read)),
          kind,
          from,
          to
        )
        if (!changes) return `"${to}" cannot replace "${from}" here.`
        if (!current()) return 'Project language analysis is not ready.'
        await files.fileHistory.writeAll(changes)
        await files.reloadEntity()
        return null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    },
    /**
     * Name a clip in the entity, so Parts lists it and its scripts can play
     * it; `name` gets a number when taken. Returns why it could not, or null.
     */
    nameClip: async (clipId: string, name: string): Promise<string | null> => {
      const context = props.context
      const owner = entityOwnerPath()
      if (!context?.writeText || !owner) return 'No entity to name the clip in.'
      try {
        const text = await context.readText(owner)
        const named = nameClipEdit({ path: owner, text }, clipId, name)
        if ('error' in named) return named.error
        if (named.text !== text) {
          await files.fileHistory.write(owner, named.text)
          await files.reloadEntity()
        }
        return null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    },
    /**
     * Forget a deleted clip in the entity (its short names and the scripts
     * that start it). Returns a note for the artist, such as a controller
     * that still names it, or null.
     */
    unnameClip: async (clipId: string): Promise<string | null> => {
      const context = props.context
      const owner = entityOwnerPath()
      if (!context?.writeText || !owner) return null
      try {
        const text = await context.readText(owner)
        const result = unnameClipEdit({ path: owner, text }, clipId)
        if ('error' in result) return result.error
        if (result.text === text) return null
        const controllers = entityState()?.definition?.controllers ?? {}
        const users = Object.entries(controllers)
          .filter(([, controller]) => {
            const states = (controller as { states?: Record<string, { animations?: unknown }> })
              .states
            // A state's animations: names, or `{ name: weight }` objects.
            const played = (animations: unknown) =>
              (Array.isArray(animations) ? animations : []).flatMap(entry =>
                typeof entry === 'string'
                  ? [entry]
                  : entry && typeof entry === 'object'
                    ? Object.keys(entry)
                    : []
              )
            return Object.values(states ?? {}).some(state =>
              played(state.animations).some(name => result.names.includes(name))
            )
          })
          .map(([id]) => id)
        await files.fileHistory.write(owner, result.text)
        await files.reloadEntity()
        return users.length
          ? `${users.join(', ')} still ${users.length === 1 ? 'plays' : 'play'} ${result.names.join(', ')}.`
          : null
      } catch (cause) {
        return cause instanceof Error ? cause.message : String(cause)
      }
    }
  }
}
