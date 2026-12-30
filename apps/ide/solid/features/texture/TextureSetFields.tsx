import { createEffect, onCleanup, Show, untrack } from 'solid-js'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import { NONE } from '@salpland/json-source/tape'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import { JsonForm } from '../../../app/features/json-form/jsonForm'
import { LocalText } from '../../../app/features/json-form/localText'
import type { IdeLanguageClient } from '../../../app/workbench/lsp/ideLanguageClient'
import { agentSchemaScratchPath } from '../../../app/workbench/lsp/scratchDocuments'
import { JsonFormSurface } from '../json-form/JsonFormSurface'
import type { TextureMaterialSnapshot } from './contracts'

export type TextureSetFieldCommands = {
  /** Project language service for catalog-backed fields, when connected. */
  languageService(): { connection: LanguageServerConnection; client: IdeLanguageClient } | null
  updateLayer(name: string, value: unknown): Promise<boolean>
}

type TextureSetFieldsProps = {
  material: TextureMaterialSnapshot
  readOnly: boolean
  commands: TextureSetFieldCommands
  onError(message: string | null): void
  onSaving(name: string | null): void
}

const ROOT = '/minecraft:texture_set'

/**
 * The maps of a texture set in the shared form. It works on a copy of the file, and every change
 * goes through the canonical layer update, so JSONC, unknown fields, history and conflicts stay
 * intact.
 */
export function TextureSetFields(props: TextureSetFieldsProps) {
  return (
    <Show when={props.material.documentPath ?? 'new'} keyed>
      {_path => <Fields {...props} />}
    </Show>
  )
}

function Fields(props: TextureSetFieldsProps) {
  const { documentPath, documentSource } = untrack(() => props.material)
  const text = new LocalText(documentSource)
  const json = new JsonForm(text.document, {
    root: ROOT,
    // Maps are added and removed through texture setup, so the form only edits existing ones.
    isRootFixed: true,
    identity: `texture-set:${documentPath}`,
    filePath: documentPath ?? undefined
  })
  const service = untrack(() => props.commands.languageService())
  // The catalog knows this copy by its path, like the file of the project.
  if (service && documentPath) {
    const uri = service.connection.toFileUri(agentSchemaScratchPath(documentPath))
    json.schemas.connect({ ...service, uri })
  }
  let generation = 0
  let isDisposed = false
  let isSaving = false
  /** What every map is in the file, or will be as soon as it is saved. */
  let known = new Map<string, unknown>()

  const layerOf = (name: string) => untrack(() => props.material.document?.layers[name])
  const isReference = (name: string) => layerOf(name)?.kind === 'reference'
  const valueOf = (name: string): unknown => {
    const { tape } = json.form
    const root = tape.find(ROOT)
    const entry = root === NONE ? NONE : tape.named(root, name)
    const value = entry === NONE ? undefined : tape.value(entry)
    return isReference(name) && typeof value === 'string' ? value.trim() : value
  }
  /** The maps that somebody has changed and that are not saved yet. */
  const unsaved = () =>
    [...known.keys()].filter(name => {
      const value = valueOf(name)
      return value !== undefined && !jsonEquals(value, known.get(name))
    })
  /** Takes over the file, except for what is still waiting to be saved. */
  const read = () => {
    const { document, documentSource } = untrack(() => props.material)
    const waiting = unsaved().map(name => [name, valueOf(name)] as const)
    known = new Map(
      Object.entries(document?.layers ?? {}).map(([name, { value }]) => [name, value])
    )
    text.sync(documentSource)
    for (const [name, value] of waiting)
      if (valueOf(name) !== undefined)
        json.form.edit({ kind: 'set', pointer: `${ROOT}/${name}`, value })
  }
  /** Saves one map after the other. */
  const save = async () => {
    if (isSaving) return
    isSaving = true
    let name: string | undefined
    while (!isDisposed && (name = unsaved()[0]) !== undefined) await saveLayer(name)
    isSaving = false
  }
  const saveLayer = async (name: string) => {
    const value = valueOf(name)
    known.set(name, value)
    const id = generation
    const isCurrent = () => !isDisposed && id === generation
    const fail = (message: string) => {
      if (!isCurrent()) return
      props.onError(message)
      read()
    }
    if (isReference(name) && !value) return fail('A linked map reference cannot be empty.')
    props.onSaving(name)
    props.onError(null)
    try {
      const isDone = await props.commands.updateLayer(name, value)
      if (!isDone) fail('The texture-set field could not be updated.')
    } catch (cause) {
      fail(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (isCurrent()) props.onSaving(null)
    }
  }
  createEffect(
    () => ({ revision: props.material.sourceRevision, source: props.material.documentSource }),
    () => {
      generation++
      props.onSaving(null)
      props.onError(null)
      read()
    }
  )
  createEffect(
    () => props.readOnly,
    isReadonly => json.setReadonly(isReadonly)
  )
  text.watch(json.form, () => void save())
  onCleanup(() => {
    isDisposed = true
    json.dispose()
    text.dispose()
  })
  return <JsonFormSurface json={json} label="Texture set" isFitted class="max-h-96" />
}
