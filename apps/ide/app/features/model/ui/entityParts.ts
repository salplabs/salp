import { createMemo } from 'solid-js'
import { isObject } from './ModelLookShared'
import type { ModelPreviewController } from './useModelRuntime'

/** The description of the entity that shows the model. */
export const entityDescription = (preview: ModelPreviewController) => {
  const value = preview.exposed.entity()?.definition?.description
  return isObject(value) ? value : null
}

/** What the entity names, in the order of its file. */
export function createEntityParts(props: { preview: ModelPreviewController }) {
  const description = createMemo(() => entityDescription(props.preview))
  const named = (key: string): [string, string][] => {
    const value = description()?.[key]
    return isObject(value)
      ? Object.entries(value).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        )
      : []
  }
  const rawControllers = () =>
    Array.isArray(description()?.render_controllers)
      ? (description()!.render_controllers as unknown[])
      : []
  // Each controller with its entry's place in the list; one entry may name several.
  const controllerEntries = () =>
    rawControllers().flatMap((entry, index) =>
      typeof entry === 'string'
        ? [{ id: entry, index, shared: false }]
        : isObject(entry)
          ? Object.keys(entry).map(id => ({ id, index, shared: Object.keys(entry).length > 1 }))
          : []
    )
  // Rows move entries only while each row is one whole entry of the list.
  const orderable = () =>
    controllerEntries().length === rawControllers().length &&
    controllerEntries().every(entry => !entry.shared)
  const controllers = () => named('animations').filter(([, id]) => id.startsWith('controller.'))
  // The clips the entity names, by the short names its scripts and controllers use.
  const namedClips = () => named('animations').filter(([, id]) => !id.startsWith('controller.'))

  return { description, named, controllerEntries, orderable, controllers, namedClips }
}
export type EntityParts = ReturnType<typeof createEntityParts>
