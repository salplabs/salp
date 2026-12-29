import { createEffect, onCleanup, Show, untrack } from 'solid-js'
import { jsonEqual } from '@salpland/editor-json-form'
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
  createEffect(
    () => ({ revision: props.material.sourceRevision, source: props.material.documentSource }),
    ({ source }) => {
      generation++
      text.sync(source)
      props.onSaving(null)
      props.onError(null)
    }
  )
  createEffect(
    () => props.readOnly,
    isReadonly => json.setReadonly(isReadonly)
  )

  /** The first map that differs from the file. An edit changes no more than one. */
  const changed = (): [name: string, value: unknown] | null => {
    const { tape } = json.form
    const root = tape.find(ROOT)
    if (root === NONE) return null
    const { layers } = props.material.document ?? {}
    for (const [name, layer] of Object.entries(layers ?? {})) {
      const entry = tape.named(root, name)
      const value = entry === NONE ? undefined : tape.value(entry)
      if (!jsonEqual(value, layer.value)) return [name, value]
    }
    return null
  }
  const save = async () => {
    const change = untrack(changed)
    if (isDisposed || !change) return
    const { layers } = props.material.document!
    const [name] = change
    let [, value] = change
    const isReference = layers[name]!.kind === 'reference'
    if (isReference && typeof value === 'string') value = value.trim()
    const restore = () => text.sync(untrack(() => props.material.documentSource))
    if (isReference && !value) {
      props.onError('A linked map reference cannot be empty.')
      restore()
      return
    }
    const id = ++generation
    const isCurrent = () => !isDisposed && id === generation
    const fail = (message: string) => {
      if (!isCurrent()) return
      props.onError(message)
      restore()
    }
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
  // The copy hears of an edit first, and its values can be read once the form has followed.
  let isEdited = false
  text.onEdit = () => (isEdited = true)
  json.form.subscribe(() => {
    if (!isEdited) return
    isEdited = false
    void save()
  })
  onCleanup(() => {
    isDisposed = true
    json.dispose()
    text.dispose()
  })
  return <JsonFormSurface json={json} label="Texture set" isFitted class="max-h-96" />
}
