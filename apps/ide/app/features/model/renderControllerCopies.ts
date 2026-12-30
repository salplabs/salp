/**
 * Giving an entity its own copy of a render controller: the copy's
 * identifier, the file it goes in, and the entity edit that uses it instead
 * of the original. The copy keeps the original's comments when both live in
 * the same project file.
 */
import {
  editJsonc,
  Jsonc,
  appendJsoncObjectProperty,
  childPointer,
  jsoncNodeValue,
  renameJsoncProperty,
  replaceJsoncValue
} from '@salpland/json-source'
import { duplicateRenderController, renderControllerFile } from '@salpland/editor-model'
import { descriptionPointer } from './entityDescriptionEdits'
import { entityShortId, resourcePackPrefix, type TemplateFile } from './entityTemplates'

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * An identifier for the entity's copy: `controller.render.<entity>`, then
 * `_2`, `_3`… until neither `taken` nor the original has it.
 */
export function renderControllerCopyId(
  original: string,
  identifier: string,
  taken: (id: string) => boolean
): string {
  const base = `controller.render.${entityShortId(identifier)}`
  for (let attempt = 1; ; attempt++) {
    const id = attempt === 1 ? base : `${base}_${attempt}`
    if (id !== original && !taken(id)) return id
  }
}

/** The file a new controller for the entity at `entityPath` goes in. */
export function renderControllerCopyPath(
  entityPath: string,
  identifier: string,
  pack?: string
): string {
  return `${resourcePackPrefix(entityPath, pack)}render_controllers/${entityShortId(identifier)}.render_controllers.json`
}

/**
 * The entity using `to` wherever its `render_controllers` name `from`, its
 * conditions kept. Null when the entity does not list `from`.
 */
export function switchRenderControllerEdit(file: Jsonc, from: string, to: string): Jsonc | null {
  const base = descriptionPointer(file)
  if (base === null) return null
  const listPointer = childPointer(base, 'render_controllers')
  const list = jsoncNodeValue(file, listPointer)
  if (!Array.isArray(list)) return null
  let next: Jsonc | null = file
  let found = false
  for (const [index, entry] of list.entries()) {
    const item = childPointer(listPointer, index)
    if (entry === from) next = next && replaceJsoncValue(next, item, to)
    else if (isObject(entry) && from in entry)
      next = next && renameJsoncProperty(next, childPointer(item, from), to)
    else continue
    found = true
  }
  return found ? next : null
}

/**
 * Where the copy goes: into the original's file when the project has it,
 * otherwise into `target` (the entity's own controller file), created when
 * missing. Returns the new or changed file, or null when it does not fit.
 */
export function placeRenderControllerCopy(options: {
  from: string
  to: string
  /** The controller as the entity reads it, used when the original's text is not in the project. */
  controller: unknown
  /** The original's project file, when it is in the project. */
  original: TemplateFile | null
  /** The file to put the copy in otherwise; `text` null when it does not exist yet. */
  target: { path: string; text: string | null }
}): { path: string; before: string | null; after: string } | null {
  const { from, to, original, target } = options
  if (original) {
    const after = editJsonc(original.text, file => duplicateRenderController(file, from, to))
    return after ? { path: original.path, before: original.text, after } : null
  }
  if (!isObject(options.controller)) return null
  if (target.text === null)
    return {
      path: target.path,
      before: null,
      after: renderControllerFile({ [to]: options.controller })
    }
  const file = new Jsonc(target.text)
  if (jsoncNodeValue(file, childPointer('/render_controllers', to)) !== undefined) return null
  const after = appendJsoncObjectProperty(file, '/render_controllers', to, options.controller)
  return after ? { path: target.path, before: target.text, after: after.source } : null
}
