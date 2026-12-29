import {
  dynamicEntryStarter,
  requestJsonEditorCompletionPage,
  requestJsonEditorModel,
  requestSchemaReferencePlaces,
  type JsonEditorModel,
  type LanguageServerConnection
} from '@salpland/ide-runtime/browser'
import {
  eventSlots,
  flowComponentCatalog,
  flowEventResponseCatalog,
  flowFilterCatalog,
  propertyStarter,
  type EventSlot,
  type FlowEventResponseCatalogEntry
} from '@salpland/editor-flow'
import {
  formIssuesByPointer,
  formSchemaFromEditorModel,
  formSchemaFromEditorProperty,
  inferFormSchema,
  type FormIssue,
  type FormSchema
} from '@salpland/editor-json-form'
import { lastPointerSegmentOf, parentPointerOf } from '@salpland/json-source'
import type { EditorDocument } from '@salpland/pegea/document'
import type { IdeLanguageClient } from '~/workbench/lsp/ideLanguageClient'
import {
  syncHeadlessLspDocument,
  type HeadlessLspDocument
} from '~/workbench/lsp/headlessLspDocument'
import { lspScratchUri } from '~/workbench/lsp/lspScratch'
import { Cell } from './cell'

const ENTITY = '/minecraft:entity'
const PROBE = `${ENTITY}/events/salp:probe`
const RETRIES = 3

export interface FlowServer {
  readonly connection?: LanguageServerConnection | null
  readonly client?: IdeLanguageClient | null
  readonly uri?: string | null
}

export interface ComponentEntry {
  readonly name: string
  readonly value: unknown
}

export interface FlowCatalog {
  readonly components: readonly ComponentEntry[]
  readonly responses: readonly FlowEventResponseCatalogEntry[]
  readonly filters: readonly FlowEventResponseCatalogEntry[]
  readonly events: readonly string[]
  /** Where components can trigger events, by their name. Null until the language server has said. */
  readonly slots: ReadonlyMap<string, readonly EventSlot[]> | null
}

export interface CardForm {
  readonly schema: FormSchema
  readonly issues: ReadonlyMap<string, readonly FormIssue[]>
}

const EMPTY: FlowCatalog = { components: [], responses: [], filters: [], events: [], slots: null }

/**
 * Everything the editor learns from the language server. What can be added does not depend on the
 * entity, so the questions about it go to a tiny document of their own, which never has to be sent
 * again while the entity is edited.
 */
export class FlowCatalogs {
  readonly catalog = new Cell<FlowCatalog>(EMPTY)
  readonly isLoading = new Cell(false)

  private server: FlowServer = {}
  private entity: HeadlessLspDocument | null = null
  private scratch: HeadlessLspDocument | null = null
  private requests = new AbortController()

  constructor(
    private readonly filePath: string,
    private readonly document: EditorDocument,
    private readonly formatVersion: () => unknown
  ) {}

  /** Has to be called with every other server, and with the same one it does nothing. */
  connect(server: FlowServer): void {
    const { connection, client, uri } = this.server
    if (server.connection === connection && server.client === client && server.uri === uri) return
    this.release()
    this.server = server
    this.requests = new AbortController()
    if (!server.connection || !server.uri) return
    this.entity = syncHeadlessLspDocument(
      null,
      server.client,
      server.uri,
      this.filePath,
      this.document.text.toString()
    )
    this.scratch = this.openScratch()
    void this.load()
  }

  private openScratch(): HeadlessLspDocument | null {
    const { client, uri } = this.server
    const source = JSON.stringify({
      format_version: this.formatVersion() ?? '1.21.0',
      'minecraft:entity': {
        // Its own name keeps it out of everything that looks for entities.
        description: { identifier: 'salp_scratch:flow' },
        components: {},
        events: { 'salp:probe': { filters: {} } }
      }
    })
    return syncHeadlessLspDocument(
      null,
      client,
      lspScratchUri(uri!, 'flow.json'),
      this.filePath,
      source
    )
  }

  private async load(): Promise<void> {
    const { signal } = this.requests
    const { uri } = this.scratch ?? {}
    if (!uri) return
    this.isLoading.set(true)
    // Each part shows up as soon as it is there.
    const part = async (question: Promise<Partial<FlowCatalog>>) => {
      const answer = await question
      if (!signal.aborted) this.catalog.set({ ...this.catalog.now, ...answer })
    }
    await Promise.all([
      part(this.loadComponents(uri)),
      part(this.loadSlots(uri)),
      part(this.model(uri, PROBE).then(model => ({ responses: flowEventResponseCatalog(model) }))),
      part(
        this.model(uri, `${PROBE}/filters`).then(model => ({ filters: flowFilterCatalog(model) }))
      ),
      part(
        this.model(uri, `${ENTITY}/events`).then(model => ({
          events: (model?.properties ?? [])
            .map(property => property.name)
            // A bare `minecraft:` is only there to start a new name with.
            .filter(name => name.startsWith('minecraft:') && !name.endsWith(':'))
            .sort()
        }))
      )
    ])
    if (!signal.aborted) this.isLoading.set(false)
  }

  private async loadComponents(uri: string): Promise<Partial<FlowCatalog>> {
    const direct = await this.model(uri, `${ENTITY}/components`)
    const parent = direct?.properties.length ? null : await this.model(uri, ENTITY, true)
    const { names, properties, dynamicProperties } = flowComponentCatalog(direct, parent)
    const known = new Map(properties.map(property => [property.name, property]))
    return {
      components: names.map(name => {
        const property = known.get(name)
        const value = property ? propertyStarter(property) : dynamicEntryStarter(dynamicProperties)
        return { name, value: value ?? {} }
      })
    }
  }

  /** A server that has just started may not know a document yet, which looks like no answer. */
  private async model(
    uri: string,
    pointer: string,
    recursive = false
  ): Promise<JsonEditorModel | null> {
    const { signal } = this.requests
    const { connection } = this.server
    for (let attempt = 0; connection && !signal.aborted; attempt++) {
      let model: JsonEditorModel | null
      try {
        model = await requestJsonEditorModel(connection, uri, pointer, signal, { recursive })
      } catch {
        return null
      }
      if (model || attempt === RETRIES) return model
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
    }
    return null
  }

  private async loadSlots(uri: string): Promise<Partial<FlowCatalog>> {
    const { signal } = this.requests
    const { connection } = this.server
    const query = { uri, pointer: `${ENTITY}/components`, kind: 'entity', key: 'event' }
    for (let attempt = 0; connection && !signal.aborted && attempt <= RETRIES; attempt++) {
      const places = await requestSchemaReferencePlaces(connection, query, signal).catch(() => [])
      if (places.length) return { slots: eventSlots(places) }
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
    }
    return {}
  }

  /** How a value of the entity is edited, whatever kind of value it is. */
  async form(pointer: string, value: unknown): Promise<CardForm> {
    const { client } = this.server
    const { uri } = this.entity ?? {}
    client?.documents.flush()
    const isObject = !!value && typeof value === 'object' && !Array.isArray(value)
    const model = uri ? await this.model(uri, pointer, true) : null
    const issues = formIssuesByPointer(model?.diagnostics ?? [])
    if (model && isObject && (model.properties.length || model.dynamicProperties))
      return { schema: formSchemaFromEditorModel(model), issues }
    // Lists and simple values are described by what they are in.
    const name = lastPointerSegmentOf(pointer)
    const parent = uri ? await this.model(uri, parentPointerOf(pointer), true) : null
    const property = parent?.properties.find(member => member.name === name)
    return {
      schema: property ? formSchemaFromEditorProperty(property) : inferFormSchema(value),
      issues
    }
  }

  /** What a value of the entity can be. */
  async options(offset: number): ReturnType<typeof requestJsonEditorCompletionPage> {
    const { connection, client } = this.server
    if (!connection || !this.entity) return { items: [], isIncomplete: false }
    client?.documents.flush()
    const { text } = this.document
    const line = text.lineAt(offset)
    return requestJsonEditorCompletionPage(connection, this.entity.uri, {
      line,
      character: offset - text.lineStart(line)
    }).catch(() => ({ items: [], isIncomplete: false }))
  }

  private release(): void {
    this.requests.abort()
    for (const document of [this.entity, this.scratch]) document?.release()
    this.entity = this.scratch = null
  }

  dispose(): void {
    this.release()
    this.server = {}
  }
}
