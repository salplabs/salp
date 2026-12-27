import { createEffect, createMemo, onCleanup, onSettled, untrack } from 'solid-js'
import { applyFormEditToValue, inferFormSchema, type FormEdit } from '@salpland/editor-json-form'
import { pointerSegments } from '@salpland/json-source'
import {
  closeHeadlessLspDocument,
  syncHeadlessLspDocument,
  type HeadlessLspDocumentState
} from '../../../app/workbench/lsp/headlessLspDocument'
import { agentSchemaScratchPath } from '../../../app/workbench/lsp/scratchDocuments'
import { SolidJsonForm } from '../json-form/SolidJsonForm'
import { useJsonSchemas } from '../json-form/useJsonSchemas'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import type { IdeLspWorkspace } from '../../../app/workbench/lsp/ideLspWorkspace'
import type { TextureMaterialSnapshot } from './contracts'

export type TextureSetFieldCommands = {
  /** Project language service for catalog-backed fields, when connected. */
  languageService(): { connection: LanguageServerConnection; workspace: IdeLspWorkspace } | null
  updateLayer(name: string, value: unknown): Promise<boolean>
}

const ROOT = '/minecraft:texture_set'

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/**
 * Texture-set fields through the shared JSON form and the catalog schema of
 * the actual texture-set document. Every change goes through the canonical
 * layer update, so JSONC, unknown fields, history and conflicts stay intact.
 */
export function TextureSetFields(props: {
  material: TextureMaterialSnapshot
  readOnly: boolean
  commands: TextureSetFieldCommands
  onError(message: string | null): void
  onSaving(name: string | null): void
}) {
  const service = untrack(() => props.commands.languageService())
  const value = createMemo(() =>
    record(record(props.material.documentValue)['minecraft:texture_set'])
  )
  const location = createMemo(() => {
    const path = props.material.documentPath
    return service && path
      ? { path, uri: service.connection.toFileUri(agentSchemaScratchPath(path)) }
      : null
  })
  // The catalog resolves this scratch copy by its texture-set path, like the project file.
  let document: HeadlessLspDocumentState = { workspace: null, uri: null }
  createEffect(
    () => ({ location: location(), source: props.material.documentSource }),
    next => {
      document = syncHeadlessLspDocument(
        document,
        service?.workspace,
        next.location?.uri,
        next.location?.path ?? '',
        next.source
      )
    }
  )
  onCleanup(() => {
    document = closeHeadlessLspDocument(document)
  })
  const schemas = useJsonSchemas(() => ({
    connection: service?.connection,
    uri: location()?.uri,
    source: props.material.documentSource,
    value: props.material.documentValue,
    pointers: [ROOT],
    publishedDiagnostics: false
  }))
  // Maps are added and removed through texture setup, so the form only edits existing layers.
  const schema = createMemo(() => {
    const catalog = schemas.available() ? schemas.schemaAt(ROOT) : null
    return { ...(catalog?.properties.length ? catalog : inferFormSchema(value())), readOnly: true }
  })

  let generation = 0,
    disposed = false
  onSettled(() => () => {
    disposed = true
  })
  createEffect(
    () => ({
      path: props.material.documentPath,
      revision: props.material.sourceRevision,
      source: props.material.documentSource
    }),
    () => {
      generation++
      props.onSaving(null)
      props.onError(null)
    }
  )
  const edit = async (change: FormEdit) => {
    if (disposed || props.readOnly) return
    const [name] = pointerSegments(change.pointer)
    const layer = name ? props.material.document?.layers[name] : undefined
    const topLevel = pointerSegments(change.pointer).length === 1
    if (!name || !layer || change.kind === 'rename' || (topLevel && change.kind !== 'set')) {
      props.onError('Add or remove maps through texture setup.')
      return
    }
    const next = applyFormEditToValue(value(), change)
    let layerValue = record(next)[name]
    if (layer.kind === 'reference' && typeof layerValue === 'string') layerValue = layerValue.trim()
    if (layer.kind === 'reference' && !layerValue) {
      props.onError('A linked map reference cannot be empty.')
      return
    }
    const id = ++generation
    const documentPath = props.material.documentPath,
      sourceRevision = props.material.sourceRevision,
      documentSource = props.material.documentSource
    const current = () =>
      !disposed &&
      id === generation &&
      props.material.documentPath === documentPath &&
      props.material.sourceRevision === sourceRevision &&
      props.material.documentSource === documentSource
    props.onSaving(name)
    props.onError(null)
    try {
      const ok = await props.commands.updateLayer(name, layerValue)
      if (!ok && current()) props.onError('The texture-set field could not be updated.')
    } catch (cause) {
      if (current()) props.onError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current()) props.onSaving(null)
    }
  }
  return (
    <SolidJsonForm
      class="-mx-2"
      schema={schema()}
      value={value()}
      rootPointer={ROOT}
      readOnly={props.readOnly}
      defaultExpandDepth={3}
      resolveSchema={schemas.resolve}
      isLoading={schemas.isLoading}
      onRows={schemas.observeRows}
      loadOptions={schemas.loadOptions}
      diagnostics={schemas.diagnostics()}
      documentKey={location()?.uri}
      filePath={props.material.documentPath ?? undefined}
      onEdit={change => {
        const relative = (pointer: string) => pointer.slice(ROOT.length)
        void edit(
          change.kind === 'reorder'
            ? { ...change, pointer: relative(change.pointer), target: relative(change.target) }
            : { ...change, pointer: relative(change.pointer) }
        )
      }}
    />
  )
}
