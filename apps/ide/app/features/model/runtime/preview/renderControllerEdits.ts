import { editJsonc, type Jsonc } from '@salplabs/json-source'
import {
  placeRenderControllerCopy,
  renderControllerCopyId,
  renderControllerCopyPath,
  switchRenderControllerEdit
} from '../../renderControllerCopies'
import type { FileEdits } from './fileEdits'
import type { PreviewOwner } from './owner'
import { definitionPath, readOwnText } from './projectFiles'
import type { PreviewHost } from './types'

/** Changes and copies the render controllers of the entity. */
export function createRenderControllerEdits(
  { props }: PreviewHost,
  { owner: { entityState, entityOwnerPath }, files }: { owner: PreviewOwner; files: FileEdits }
) {
  /** The file declaring a controller (an animation controller by default), or null. */
  async function controllerFile(
    id: string,
    fileType:
      | 'clientAnimationController'
      | 'renderController'
      | 'clientAnimation'
      | 'particle'
      | 'soundDefinition' = 'clientAnimationController'
  ): Promise<string | null> {
    const context = props.context
    if (!context) return null
    return definitionPath(context, id, fileType).catch(() => null)
  }

  /**
   * The file of a render controller the studio may change for this entity,
   * and the other entities and attachables that use it (an edit changes
   * them too). A vanilla controller cannot change; it can be duplicated.
   */
  async function renderControllerToEdit(
    id: string
  ): Promise<{ path: string; users: string[] } | { error: string }> {
    const context = props.context
    const owner = entityOwnerPath()
    if (!context?.writeText || !owner) return { error: 'This preview cannot change files.' }
    const path = await controllerFile(id, 'renderController')
    if (!path) return { error: `No file declares ${id}.` }
    if (path.startsWith('__vanilla__/'))
      return { error: `Vanilla controller. Duplicate it to edit.` }
    const users = await context
      .requestLightningFindMultiple({
        fileTypes: ['clientEntity', 'attachable'],
        cacheKey: 'renderControllerIdentifier',
        matches: [id],
        fetchAll: true
      })
      .catch(() => [] as string[])
    return { path, users: [...new Set(users)].filter(user => user !== owner).sort() }
  }

  return {
    controllerFile,
    renderControllerToEdit,
    /**
     * Change a render controller's file: `change` gets its text as it is now
     * and returns the new text, or null when the change does not fit. One
     * undo step; the entity reloads. Returns why it could not, or null.
     */
    editRenderController: async (
      id: string,
      change: (file: Jsonc) => Jsonc | null
    ): Promise<string | null> => {
      const target = await renderControllerToEdit(id).catch((cause: unknown) => ({
        error: cause instanceof Error ? cause.message : String(cause)
      }))
      if ('error' in target) return target.error
      return files.editProjectFile(target.path, change, 'the controller', files.reloadEntity)
    },
    /**
     * Give the entity its own copy of a render controller: the copy goes
     * beside the original when the project has it, otherwise into the
     * entity's own controller file, and the entity draws the copy in its
     * place. One undo step. Returns the copy's identifier, or why not.
     */
    duplicateRenderController: async (id: string): Promise<{ id: string } | { error: string }> => {
      const context = props.context
      const owner = entityOwnerPath()
      const definition = entityState()?.definition
      if (!context?.writeText || !owner || !definition)
        return { error: 'This preview cannot change files.' }
      try {
        const description = definition.description as { identifier?: unknown } | undefined
        const identifier =
          typeof description?.identifier === 'string' ? description.identifier : 'entity'
        const [entityText, found] = await Promise.all([
          context.readText(owner),
          controllerFile(id, 'renderController')
        ])
        const original =
          found && !found.startsWith('__vanilla__/')
            ? { path: found, text: await context.readText(found) }
            : null
        const targetPath = renderControllerCopyPath(
          owner,
          identifier,
          context.packRoots?.().resourcePack
        )
        const targetText = original
          ? null
          : await readOwnText(context, targetPath).catch(() => null)
        const taken = new Set(Object.keys(definition.renderControllers ?? {}))
        let to = renderControllerCopyId(id, identifier, candidate => taken.has(candidate))
        while (await controllerFile(to, 'renderController')) {
          taken.add(to)
          to = renderControllerCopyId(id, identifier, candidate => taken.has(candidate))
        }
        const placed = placeRenderControllerCopy({
          from: id,
          to,
          controller: definition.renderControllers?.[id],
          original,
          target: { path: targetPath, text: targetText }
        })
        const entityAfter = editJsonc(entityText, file => switchRenderControllerEdit(file, id, to))
        if (!placed || !entityAfter) return { error: `${id} cannot be copied for this entity.` }
        await files.fileHistory.writeAll([
          { path: owner, before: entityText, after: entityAfter },
          { path: placed.path, before: placed.before, after: placed.after }
        ])
        await files.reloadEntity()
        return { id: to }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    }
  }
}
