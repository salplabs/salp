import {
  createMemo as computed,
  createEffect,
  onCleanup,
  isPending,
  untrack
} from '@solidjs/signals'
import { flowInputsEqual } from './runtime'
import type { Accessor as ComputedRef } from '@solidjs/signals'

import {
  requestJsonEditorCompletionPage,
  requestJsonEditorModel,
  type JsonEditorModel,
  type JsonEditorProperty,
  type LanguageServerConnection
} from '@salpland/ide-runtime/browser'
import {
  buildFlowGraph,
  FLOW_FILTER_GROUP_KEYS,
  flowFilterCatalog,
  flowValueAt,
  type FlowEventPortDefinition,
  type FlowGraph,
  type FlowNode,
  isFlowResponseNode,
  flowComponentCatalog,
  flowEventResponseCatalog,
  type FlowEventResponseCatalogEntry
} from '@salpland/editor-flow'
import {
  jsoncNodeLocations,
  lastPointerSegmentOf,
  isPointerWithin,
  parentPointerOf,
  valueAtPointer
} from '@salpland/json-source'
import { flowEventPortDefinitions } from '../flowEventPorts'
import { formSchemaFromEditorProperty, type FormSchema } from '@salpland/editor-json-form'
import { flowScratchPointer, type FlowScratchDocument } from '../flowLspScratch'

type FlowSchemaProps = {
  readonly?: boolean
  modelValue: string
  sourceResource?: { source: { value: string } }
  lspConnection?: LanguageServerConnection | null
  lspUri?: string | null
}

type FlowSchemaOptions = {
  props: FlowSchemaProps
  graph: ComputedRef<FlowGraph>
  parsedValue: ComputedRef<unknown>
  selectedNode: ComputedRef<FlowNode | undefined>
  selectedNodeId: ComputedRef<string | null>
  componentEventPorts: ComputedRef<Map<string, FlowEventPortDefinition[]>>
  setComponentEventPorts(ports: Map<string, FlowEventPortDefinition[]>): void
  /** Pending property values written ahead of their source commit. */
  optimisticValues: ComputedRef<Map<string, unknown>>
  /** Hidden server document holding drafts and library probes. */
  scratch: ComputedRef<FlowScratchDocument>
  scratchUri: ComputedRef<string | null>
  /** Publish the latest scratch text before querying it. */
  syncScratch: () => void
}

/** A selected node's value with the schema the inspector edits it through. */
type FlowPropertyForm = {
  schema: FormSchema
  value: unknown
  pointer: string
  rootLabel?: string
}

/** Where the server answers questions about a node: the entity or the scratch copy. */
type SchemaLocation = { uri: string; pointer: string; source: string }

function objectSchema(
  name: string,
  title: string,
  model: JsonEditorModel,
  readonly: boolean
): JsonEditorProperty {
  return {
    name,
    title,
    values: [],
    value_descriptions: {},
    value_options: [],
    types: ['object'],
    default_snippets: [],
    deprecated: false,
    do_not_suggest: false,
    read_only: readonly,
    required: false,
    properties: model.properties,
    items: null,
    dynamic: model.dynamicProperties
  }
}

/**
 * A filter card has a fixed identity: a single test (whose name is locked) or
 * one logical group (whose members are separate cards).
 */
function filterEditorSchema(schema: JsonEditorProperty, value: unknown): JsonEditorProperty {
  const record =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  const group = FLOW_FILTER_GROUP_KEYS.find(key => key in record)
  const groupKeys = new Set<string>(FLOW_FILTER_GROUP_KEYS)
  const properties = group
    ? schema.properties.filter(property => property.name === group)
    : schema.properties
        .filter(property => !groupKeys.has(property.name))
        .map(property =>
          property.name === 'test' ? { ...property, read_only: true, required: true } : property
        )
  return { ...schema, properties }
}

function positionAt(source: string, offset: number) {
  const before = source.slice(0, Math.max(0, Math.min(offset, source.length)))
  const lines = before.split(/\r?\n/)
  return { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 }
}

/**
 * Every schema the Flow editor shows comes from the language server: the
 * component, response, filter and built-in event catalogs, the selected
 * node's properties and options, and per-component event ports. Unplaced
 * drafts are answered from the scratch document. Every request is
 * generation-guarded so a slow response never replaces newer data.
 */
export function createFlowSchemas(options: FlowSchemaOptions) {
  const {
    props,
    graph,
    parsedValue,
    selectedNode,
    setComponentEventPorts,
    optimisticValues,
    scratch,
    scratchUri,
    syncScratch
  } = options
  const schemaContext = computed(() => ({
    connection: props.lspConnection,
    uri: props.lspUri,
    format: flowValueAt(parsedValue(), '/format_version'),
    cache: new Map<string, { signature: string; model: JsonEditorModel }>()
  }))

  /**
   * Flow owns headless LSP documents. On a cold editor load the transport can
   * become ready just before the server has registered a document, which
   * returns a valid-looking null model. Retry that transient state so schema
   * backed libraries do not stay empty until the file is reopened.
   */
  async function requestModel(
    pointer: string,
    recursive: boolean,
    uri = props.lspUri,
    connection = props.lspConnection,
    signal?: AbortSignal
  ): Promise<JsonEditorModel | null> {
    if (!connection || !uri) return null
    for (let attempt = 0; attempt < 4; attempt++) {
      if (signal?.aborted) return null
      let model: JsonEditorModel | null
      try {
        model = await requestJsonEditorModel(connection, uri, pointer, signal, { recursive })
      } catch {
        // A transport failure is not a document-registration race. Avoid
        // multiplying an already unhealthy queue with more retries.
        return null
      }
      if (model) return model
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
    }
    return null
  }

  function locationOf(node: FlowNode): SchemaLocation | null {
    if (node.pointer.startsWith('draft:')) {
      const pointer = flowScratchPointer(scratch(), node.pointer)
      const uri = scratchUri()
      return pointer && uri ? { uri, pointer, source: scratch().text } : null
    }
    return props.lspUri
      ? {
          uri: props.lspUri,
          pointer: node.pointer,
          source: props.sourceResource?.source.value ?? props.modelValue
        }
      : null
  }

  function cachedNodeSchema(node: FlowNode, signal?: AbortSignal): Promise<JsonEditorModel | null> {
    const location = locationOf(node)
    if (!location) return Promise.resolve(null)
    const signature = JSON.stringify(node.value)
    const cacheKey = `${location.uri}#${location.pointer}`
    const context = schemaContext()
    const cached = context.cache.get(cacheKey)
    if (cached?.signature === signature) return Promise.resolve(cached.model)
    if (location.uri !== props.lspUri) syncScratch()
    return requestModel(location.pointer, true, location.uri, context.connection, signal).then(
      model => {
        if (model && !signal?.aborted) context.cache.set(cacheKey, { signature, model })
        return model
      }
    )
  }

  // A native async memo owns each request's cancellation and result. Catalog,
  // selected-node schema and port enrichment can settle independently.
  const catalogInput = computed(
    () => ({
      connection: props.lspConnection,
      uri: props.lspUri,
      format: flowValueAt(parsedValue(), '/format_version'),
      root: graph().rootPointer,
      target: scratchUri(),
      eventPointer: scratch().eventPointer,
      filterProbePointer: scratch().filterProbePointer,
      eventsPointer: scratch().eventsPointer
    }),
    { equals: flowInputsEqual }
  )
  const componentCatalogRead = computed(
    async () => {
      const { connection, uri, root } = catalogInput()
      const controller = new AbortController()
      onCleanup(() => controller.abort())
      if (!connection || !uri) return flowComponentCatalog(null, null)
      const direct = await requestModel(
        `${root}/components`,
        false,
        uri,
        connection,
        controller.signal
      )
      const parent = direct?.properties.length
        ? null
        : await requestModel(root, true, uri, connection, controller.signal)
      return flowComponentCatalog(direct, parent)
    },
    { loadingValue: null }
  )
  // These questions depend only on scratch inputs, not on the component reply.
  // Separate async memos also let each cold library section publish as it arrives.
  function scratchModel(pointer: 'eventPointer' | 'filterProbePointer' | 'eventsPointer') {
    return computed(
      async () => {
        const input = catalogInput()
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        // The probes must be on the server before it is asked about them: the
        // effect that publishes scratch edits runs after this read, and an
        // answer from the older text lists no filters.
        if (input.connection && input.uri && input.target) untrack(syncScratch)
        const model =
          input.connection && input.uri && input.target
            ? await requestModel(
                input[pointer],
                false,
                input.target,
                input.connection,
                controller.signal
              )
            : null
        return { model }
      },
      { loadingValue: null }
    )
  }
  const responseRead = scratchModel('eventPointer')
  const filtersRead = scratchModel('filterProbePointer')
  const eventsRead = scratchModel('eventsPointer')
  const componentCatalogProperties = computed(() => componentCatalogRead()?.properties ?? [])
  const componentCatalogDynamicProperties = computed(
    () => componentCatalogRead()?.dynamicProperties ?? null
  )
  const componentSchemaNames = computed(() => componentCatalogRead()?.names ?? [])
  const eventResponseModel = computed(() => responseRead()?.model ?? null)
  const filterCatalog = computed(() => flowFilterCatalog(filtersRead()?.model ?? null))
  // The model lists what an `events` key can be: the game's events, but also
  // the entity's own and a bare `namespace:` to start a new name with.
  const builtInEvents = computed(() => {
    const defined = flowValueAt(parsedValue(), `${graph().rootPointer}/events`)
    return (eventsRead()?.model?.properties ?? [])
      .map(property => property.name)
      .filter(
        name =>
          name.startsWith('minecraft:') &&
          !name.endsWith(':') &&
          !(defined && typeof defined === 'object' && Object.hasOwn(defined, name))
      )
      .sort()
  })
  const eventResponseCatalog = computed<FlowEventResponseCatalogEntry[]>(() =>
    flowEventResponseCatalog(eventResponseModel())
  )
  // loadingValue is the committed first value, so isPending alone excludes
  // the initial request. Missing connection/document inputs do not start IO.
  const componentCatalogLoading = () =>
    !!(props.lspConnection && props.lspUri) &&
    (isPending(componentCatalogRead) || componentCatalogRead() === null)
  const scratchLoading = (read: ComputedRef<{ model: JsonEditorModel | null } | null>) =>
    !!(props.lspConnection && props.lspUri && scratchUri()) && (isPending(read) || read() === null)
  const eventResponseCatalogLoading = () => scratchLoading(responseRead)
  const filterCatalogLoading = () => scratchLoading(filtersRead)
  const builtInEventsLoading = () => scratchLoading(eventsRead)
  const catalogLoading = () =>
    componentCatalogLoading() ||
    eventResponseCatalogLoading() ||
    filterCatalogLoading() ||
    builtInEventsLoading()

  const portsInput = computed(
    () => ({ document: parsedValue(), uri: props.lspUri, connection: props.lspConnection }),
    { equals: flowInputsEqual }
  )
  const portsRead = computed(
    async () => {
      const input = portsInput()
      const controller = new AbortController()
      onCleanup(() => controller.abort())
      const components = buildFlowGraph(input.document).nodes.filter(
        node => node.kind === 'component'
      )
      const requests =
        input.connection && input.uri
          ? untrack(() =>
              components.map(node => ({ node, read: cachedNodeSchema(node, controller.signal) }))
            )
          : []
      const entries: Array<readonly [string, FlowEventPortDefinition[]]> = []
      for (const { node, read } of requests) {
        const model = await read
        if (controller.signal.aborted) return null
        entries.push([
          node.pointer,
          model ? flowEventPortDefinitions(model, node.value, node.pointer) : []
        ])
      }
      return new Map(entries.filter(([, definitions]) => definitions.length > 0))
    },
    { loadingValue: null }
  )
  createEffect(portsRead, ports => {
    if (ports) setComponentEventPorts(ports)
  })

  const selectedInput = computed(
    () => ({
      node: selectedNode(),
      connection: props.lspConnection,
      uri: props.lspUri,
      // A just-created draft has a new scratch location even when selection stays.
      scratch: scratch().text
    }),
    { equals: flowInputsEqual }
  )
  const selectedSchema = computed(
    async () => {
      const { node, connection } = selectedInput()
      const controller = new AbortController()
      onCleanup(() => controller.abort())
      const model =
        node && connection && (node.kind === 'component' || isFlowResponseNode(node))
          ? await untrack(() => cachedNodeSchema(node, controller.signal))
          : null
      return { id: node?.id ?? '', model }
    },
    { loadingValue: null }
  )
  const schemaLoading = () => {
    const { node, connection } = selectedInput()
    return (
      !!(
        node &&
        connection &&
        (node.kind === 'component' || isFlowResponseNode(node)) &&
        locationOf(node)
      ) &&
      (isPending(selectedSchema) || selectedSchema() === null)
    )
  }
  const selectedModel = computed(() => {
    const result = selectedSchema()
    return result?.id === selectedNode()?.id ? (result?.model ?? null) : null
  })
  const componentModel = computed(() =>
    selectedNode()?.kind === 'component' ? selectedModel() : null
  )
  const responseModel = computed(() =>
    isFlowResponseNode(selectedNode()) ? selectedModel() : null
  )
  const schemaProperty = computed(() => {
    const node = selectedNode(),
      model = componentModel()
    return node && model
      ? objectSchema(lastPointerSegmentOf(node.pointer), node.label, model, props.readonly === true)
      : null
  })

  async function loadOptions(pointer: string) {
    const connection = props.lspConnection
    if (!connection) return { items: [], isIncomplete: false }
    const draftPointer = flowScratchPointer(scratch(), pointer)
    const targetUri = scratchUri()
    const location: SchemaLocation | null = draftPointer
      ? targetUri
        ? { uri: targetUri, pointer: draftPointer, source: scratch().text }
        : null
      : props.lspUri
        ? {
            uri: props.lspUri,
            pointer,
            source: props.sourceResource?.source.value ?? props.modelValue
          }
        : null
    if (!location) return { items: [], isIncomplete: false }
    if (draftPointer) syncScratch()
    const node = jsoncNodeLocations(location.source).get(location.pointer)
    if (!node) return { items: [], isIncomplete: false }
    try {
      return await requestJsonEditorCompletionPage(
        connection,
        location.uri,
        positionAt(location.source, node.valueStart ?? node.start)
      )
    } catch {
      return { items: [], isIncomplete: false }
    }
  }

  /** The selected node's value with not-yet-committed property edits applied. */
  function editorValue(node: FlowNode): unknown {
    let value =
      node.value === undefined ? undefined : (JSON.parse(JSON.stringify(node.value)) as unknown)
    for (const [pointer, optimistic] of optimisticValues()) {
      if (pointer === node.pointer) value = optimistic
      else if (isPointerWithin(pointer, node.pointer)) {
        const relative = pointer.slice(node.pointer.length)
        const parent = valueAtPointer(value, parentPointerOf(relative))
        if (parent && typeof parent === 'object')
          (parent as Record<string, unknown>)[lastPointerSegmentOf(relative)] = optimistic
      }
    }
    return value
  }

  /** The selected component as a visual-editor form: its members are the rows. */
  const componentForm = computed<FlowPropertyForm | null>(() => {
    const node = selectedNode()
    const schema = schemaProperty()
    return node?.kind === 'component' && schema
      ? {
          schema: formSchemaFromEditorProperty(schema),
          value: editorValue(node),
          pointer: node.pointer
        }
      : null
  })

  let responseSchemaMemo: {
    key: string
    model: JsonEditorModel | null
    declared: JsonEditorProperty | undefined
    schema: JsonEditorProperty | null
  } | null = null
  const responseSchema = computed<JsonEditorProperty | null>(() => {
    const node = selectedNode()
    if (!isFlowResponseNode(node)) return null
    const isObject = Boolean(
      node.value && typeof node.value === 'object' && !Array.isArray(node.value)
    )
    // Scalar and list responses (`trigger: "go"`, `run_command: [...]`) are
    // described by the event definition's property for that response.
    const declared = eventResponseModel()?.properties.find(
      property => property.name === node.summary
    )
    const model = isObject ? responseModel() : null
    const filterGroup =
      node.kind === 'filter' && isObject
        ? (FLOW_FILTER_GROUP_KEYS.find(key => key in (node.value as Record<string, unknown>)) ?? '')
        : ''
    // Rebuild only when an input changes, so edits keep the schema's identity
    // and the visual editor re-renders just the rows that changed.
    const key = [node.kind, node.summary, node.label, props.readonly === true, filterGroup].join(
      '\u0000'
    )
    const memo = responseSchemaMemo
    if (memo && memo.key === key && memo.model === model && memo.declared === declared)
      return memo.schema
    const schema = model
      ? objectSchema(node.summary ?? node.label, node.label, model, props.readonly === true)
      : !isObject && declared
        ? declared
        : null
    const result =
      schema && node.kind === 'filter' ? filterEditorSchema(schema, node.value) : schema
    responseSchemaMemo = { key, model, declared, schema: result }
    return result
  })

  /**
   * The selected response or filter as a form whose root is the response
   * value itself, so scalar responses (`trigger: "go"`) get a control too.
   */
  const responseForm = computed<FlowPropertyForm | null>(() => {
    const node = selectedNode()
    const schema = responseSchema()
    if (!isFlowResponseNode(node) || !schema) return null
    return {
      schema: formSchemaFromEditorProperty(schema),
      value: editorValue(node),
      pointer: node.pointer,
      rootLabel: node.label
    }
  })

  return {
    componentModel,
    schemaLoading,
    componentCatalogProperties,
    componentCatalogDynamicProperties,
    componentSchemaNames,
    componentCatalogLoading,
    eventResponseCatalog,
    eventResponseCatalogLoading,
    filterCatalog,
    filterCatalogLoading,
    builtInEvents,
    builtInEventsLoading,
    catalogLoading,
    componentForm,
    responseForm,
    loadOptions
  }
}
