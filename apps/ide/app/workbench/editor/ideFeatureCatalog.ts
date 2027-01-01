import type { FileOpenTarget, IdeFeatureSettings } from '@salplabs/ide-core'
import type { FileOpenerDefinition } from '~/shared/fileOpeners'
import type { IdeActionGroup } from '~/utils/actions'
import type { AgentToolkit as VisualToolkit } from '../agent/visualToolkit'
import type { ModelCommandToolkit } from '../agent/modelCommandToolkit'
type AgentToolkit = VisualToolkit | ModelCommandToolkit
import { validateEditorPanels, type EditorPanelDescriptor } from '../panels/editorPanels'
import type { EditorDefinition, EditorDefinitionRegistry } from './editorDefinitions'
import type { EditorRecoveryDraft } from './editorTabRecovery'
import type { IdeTab } from './ideTabs'
import { createPaneRegistrations, type PaneContribution } from './paneRegistrations'

export type IdeFeatureBody = {
  panes?: PaneContribution
  editors?: readonly EditorDefinition[]
  panels?: () => readonly EditorPanelDescriptor[]
  agentToolkits?: readonly AgentToolkit[]
}

/** Host values assembled by `composeIdeEditorContexts`. */
export type IdeEditorContextSource = 'model' | 'particle' | 'textureImage' | 'textureHost'

/**
 * Publishes a workspace editorContexts entry under `key`.
 * Use when a feature consumes another host's context (e.g. structure → texture image).
 */
type IdeEditorContextBinding = {
  key: string
  source: IdeEditorContextSource
}

export type IdeFeatureRegistration = IdeFeatureBody & {
  id: string
  editorKinds?: readonly IdeTab['kind'][]
  agentToolkitIds?: readonly string[]
  openers?: readonly FileOpenerDefinition[]
  settings?: IdeFeatureSettings
  /** Inactive command metadata that does not require the editor implementation. */
  actionMetadata?: () => readonly IdeActionGroup[]
  /** Cold identity: compose publishes this binding without loading the feature body. */
  editorContext?: IdeEditorContextBinding
}

export type LazyIdeFeatureContribution = Omit<IdeFeatureRegistration, keyof IdeFeatureBody> & {
  load(): Promise<IdeFeatureBody>
}
export type IdeFeatureDescriptor = IdeFeatureRegistration | LazyIdeFeatureContribution

function releaseAll(cleanups: readonly (() => void)[]): void {
  const errors: unknown[] = []
  for (const release of cleanups) {
    try {
      release()
    } catch (cause) {
      errors.push(cause)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Could not release IDE feature resources')
}

type FeatureEntry = {
  descriptor: IdeFeatureDescriptor
  feature: IdeFeatureRegistration
  editorKinds: readonly IdeTab['kind'][]
  toolkitIds: readonly string[]
  loaded: boolean
  pending?: Promise<void>
  cleanup?: () => void
}

/** One static application catalog owns cold metadata and demand-loaded definitions. */
export class IdeFeatureCatalog implements EditorDefinitionRegistry {
  private entries: FeatureEntry[] = []
  private active = true
  readonly paneRegistrations = createPaneRegistrations()

  constructor(descriptors: readonly IdeFeatureDescriptor[]) {
    const ids = new Set<string>()
    const editors = new Set<string>()
    const toolkits = new Set<string>()
    for (const descriptor of descriptors) {
      if (ids.has(descriptor.id)) throw new Error('Duplicate feature: ' + descriptor.id)
      ids.add(descriptor.id)
      const lazy = 'load' in descriptor
      const editorKinds =
        descriptor.editorKinds ??
        (lazy ? [] : (descriptor.editors?.map(editor => editor.type) ?? []))
      const toolkitIds =
        descriptor.agentToolkitIds ??
        (lazy ? [] : (descriptor.agentToolkits?.map(toolkit => toolkit.id) ?? []))
      for (const kind of editorKinds) {
        if (editors.has(kind)) throw new Error('Editor kind already owned: ' + kind)
        editors.add(kind)
      }
      for (const id of toolkitIds) {
        if (toolkits.has(id)) throw new Error('Agent toolkit already owned: ' + id)
        toolkits.add(id)
      }
      const feature: IdeFeatureRegistration = lazy
        ? {
            id: descriptor.id,
            editorKinds,
            agentToolkitIds: toolkitIds,
            settings: descriptor.settings,
            editorContext: descriptor.editorContext,
            actionMetadata: descriptor.actionMetadata,
            openers: descriptor.openers?.map(opener => ({
              ...opener,
              open:
                opener.open &&
                (async (request, host) => {
                  if (request.isCurrent?.() === false) return
                  try {
                    await this.loadFeature(descriptor.id)
                  } catch (error) {
                    if (request.isCurrent?.() === false) return
                    throw error
                  }
                  if (request.isCurrent?.() === false) return
                  this.assertActive()
                  await opener.open!(request, host)
                })
            }))
          }
        : descriptor
      const entry = { descriptor, feature, editorKinds, toolkitIds, loaded: !lazy }
      this.entries.push(entry)
    }
    try {
      // Validate the complete eager catalog before publishing any registration.
      for (const entry of this.entries) if (entry.loaded) this.validateBody(entry, entry.feature)
      for (const entry of this.entries)
        if (entry.loaded) entry.cleanup = this.paneRegistrations.install(entry.feature.panes ?? {})
    } catch (cause) {
      try {
        this.dispose()
      } catch (cleanupError) {
        throw new AggregateError(
          [cause, cleanupError],
          'IDE catalog activation failed and cleanup reported errors'
        )
      }
      throw cause
    }
  }

  private assertActive(): void {
    if (!this.active) throw new Error('IDE feature catalog is no longer active')
  }

  private validateBody(entry: FeatureEntry, body: IdeFeatureBody): void {
    const matches = (claims: readonly string[], actual: readonly string[]) =>
      new Set(actual).size === actual.length &&
      claims.length === actual.length &&
      actual.every(id => claims.includes(id))
    if (!matches(entry.editorKinds, body.editors?.map(editor => editor.type) ?? [])) {
      throw new Error('Editors do not match cold identity claims: ' + entry.descriptor.id)
    }
    if (!matches(entry.toolkitIds, body.agentToolkits?.map(toolkit => toolkit.id) ?? [])) {
      throw new Error('Agent toolkits do not match cold identity claims: ' + entry.descriptor.id)
    }
    if (body.panels) validateEditorPanels(body.panels())
    if (body.panes && !matches(entry.editorKinds, Object.keys(body.panes.adapters ?? {}))) {
      throw new Error('Adapters do not match cold identity claims: ' + entry.descriptor.id)
    }
    this.paneRegistrations.validate(body.panes ?? {})
  }

  async loadFeature(id: string): Promise<void> {
    this.assertActive()
    const entry = this.entries.find(entry => entry.descriptor.id === id)
    if (!entry) throw new Error('Unknown feature: ' + id)
    if (entry.loaded) return
    const descriptor = entry.descriptor
    if (!('load' in descriptor)) return
    entry.pending ??= Promise.resolve()
      .then(() => {
        this.assertActive()
        return descriptor.load()
      })
      .then(body => {
        this.assertActive()
        this.validateBody(entry, body)
        const previous = entry.feature
        try {
          entry.cleanup = this.paneRegistrations.install(body.panes ?? {}, () => {
            entry.feature = { ...body, ...previous }
            entry.loaded = true
          })
        } catch (cause) {
          entry.feature = previous
          entry.loaded = false
          throw cause
        }
      })
      .finally(() => {
        entry.pending = undefined
      })
    return entry.pending
  }

  async loadEditor(kind: string): Promise<void> {
    const entry = this.entries.find(entry =>
      entry.editorKinds.some(candidate => candidate === kind)
    )
    if (!entry) throw new Error('No feature owns editor: ' + kind)
    await this.loadFeature(entry.descriptor.id)
  }

  async loadAgentToolkit(id: string): Promise<AgentToolkit | undefined> {
    const entry = this.entries.find(entry => entry.toolkitIds.includes(id))
    if (!entry) return undefined
    await this.loadFeature(entry.descriptor.id)
    this.assertActive()
    return entry.feature.agentToolkits?.find(toolkit => toolkit.id === id)
  }

  async ensure(kind: IdeTab['kind']): Promise<void> {
    if (this.entries.some(entry => entry.editorKinds.includes(kind))) await this.loadEditor(kind)
  }

  async ensureRecovery(draft: EditorRecoveryDraft): Promise<void> {
    if (draft.kind === 'session' && draft.editorKind) {
      await this.loadEditor(draft.editorKind)
    } else if (draft.kind === 'binary') {
      await Promise.all(
        this.entries
          .filter(entry =>
            entry.feature.openers?.some(opener => opener.supports({ path: draft.path }))
          )
          .map(entry => this.loadFeature(entry.descriptor.id))
      )
    }
  }

  get(kind: IdeTab['kind']): EditorDefinition {
    const definition = this.listEditors().find(definition => definition.type === kind)
    if (!definition) throw new Error('No editor definition registered for ' + kind)
    return definition
  }

  list(): EditorDefinition[] {
    return this.listEditors()
  }
  listFeatures(): readonly IdeFeatureRegistration[] {
    return this.entries.map(entry => entry.feature)
  }
  listFeatureIds(): readonly string[] {
    return this.entries.map(entry => entry.descriptor.id)
  }
  listFileOpeners(): FileOpenerDefinition[] {
    return this.listFeatures().flatMap(feature => feature.openers ?? [])
  }
  findFileOpener(id: string): FileOpenerDefinition | undefined {
    return this.listFileOpeners().find(opener => opener.id === id)
  }
  defaultFileOpener(target: FileOpenTarget): FileOpenerDefinition | undefined {
    return this.listFileOpeners().find(opener => opener.opensByDefault?.(target))
  }
  listEditors(): EditorDefinition[] {
    return this.listFeatures().flatMap(feature => feature.editors ?? [])
  }
  listAgentToolkitIds(): string[] {
    return this.entries.flatMap(entry => [...entry.toolkitIds])
  }

  dispose(): void {
    if (!this.active) return
    this.active = false
    const cleanup = [...this.entries]
      .reverse()
      .flatMap(entry => (entry.cleanup ? [entry.cleanup] : []))
    this.entries = []
    releaseAll([...cleanup, () => this.paneRegistrations.dispose()])
  }
}
