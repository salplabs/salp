import type { ToolDiagnostic } from '@salplabs/agent-host/toolResults'
import type { AgentProjectCapabilities } from '@salplabs/agent-host/capabilities'
import type { AuthoredTextPrecondition } from '@salplabs/ide-core/workspace'
import type { AgentInspectionHost } from '../tools/inspectionTools'
import type { AgentVisualHost } from '../tools/visualToolkit'
import type { AgentSemanticHost } from '../tools/semanticTools'
import type { ModelCommandToolkit } from '../tools/modelCommandToolkit'
import type { AgentFeatureHost } from '../tools/featureTools'
import type { AgentImageHost } from '../tools/imageTools'
import type { AgentTextureHost } from '../tools/textureTools'
import type { AgentKnowledgeHost } from '../tools/knowledgeTools'
import type { AgentBatchHost } from '../tools/batchEdits'
import type { AgentDraftHost } from './drafts'

/*
 * The project surface the agent works through, kept apart from the tool dispatcher in
 * `./tools` so that the agent can scope a workspace without loading every tool.
 */

export type AgentSearchHit = {
  path: string
  line: number
  column: number
  preview: string
}

export type AgentDiagnostic = ToolDiagnostic

export type AgentWorkspace = {
  inspection?: AgentInspectionHost

  batch?: AgentBatchHost
  /** The files changed so far. */
  changedPaths?(): Promise<readonly { path: string; binary: boolean; deleted: boolean }[]>

  isCurrent?(): boolean

  semantic?: AgentSemanticHost

  capabilities?(): Promise<AgentProjectCapabilities>
  readText(path: string): Promise<string | null>
  listDirectory(path: string): Promise<readonly { name: string; kind: 'file' | 'directory' }[]>
  listFiles(): Promise<readonly string[]>
  search(query: {
    pattern: string
    caseSensitive: boolean
    includeGlobs: readonly string[]
  }): Promise<readonly AgentSearchHit[]>
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  /** Raw file bytes, for images; absent where the host cannot read them. */
  readBytes?(path: string): Promise<Uint8Array | null>
  /** Create or overwrite an image (texture edits). `writeBytes` only creates. */
  writeImage?(path: string, bytes: Uint8Array, expected?: Uint8Array | null): Promise<void>
  /** Create or overwrite a .mcstructure (structure edits). Refuses files with unsaved editor changes. */
  writeStructure?(path: string, bytes: Uint8Array, expected?: Uint8Array | null): Promise<void>
  writeText(path: string, contents: string, expected?: AuthoredTextPrecondition): Promise<void>
  remove(path: string): Promise<void>
  diagnostics(): Promise<readonly AgentDiagnostic[]>
  /**
   * Only the problems this workspace's changes add, in dependents too. Answers from the last edit's
   * check unless `full`, which runs every rule.
   */
  introduced?(full?: boolean): Promise<readonly AgentDiagnostic[]>
  build(): Promise<string>
  /** The changes as a folder on disk, for commands; what they change there is taken over. */
  shellFolder?(): Promise<string>
  gitStatus(): Promise<string>
  gitDiff(path?: string): Promise<string>
  /** Cold reusable numeric model/animation source commands; no renderer or studio session. */
  modelCommands?: () => Promise<ModelCommandToolkit | undefined>
  /** Create Feature for ListFeatures/CreateFeature; absent when the host has none. */
  features?: AgentFeatureHost
  /** Schemas, docs and vanilla samples for LookupSchema/BedrockDocs/VanillaExample. */
  knowledge?: AgentKnowledgeHost
  /** Image codec and preview rendering for the texture tools. */
  textures?: () => Promise<AgentTextureHost | undefined>
  /** Image codec and resizing for ViewImage. */
  images?: () => Promise<AgentImageHost | undefined>
  visuals?(id: 'model' | 'particle' | 'structure'): Promise<AgentVisualHost | undefined>
}

type AgentWrites =
  | 'writeText'
  | 'writeBytes'
  | 'writeImage'
  | 'writeStructure'
  | 'remove'
  | 'batch'
  | 'semantic'
  | 'diagnostics'
  | 'build'

/** The open project as agents see it: everything they change goes to one of its drafts. */
export type AgentProject = Omit<AgentWorkspace, AgentWrites> & { drafts: AgentDraftHost }

/** Recheck project ownership at every async boundary, including read→edit tool calls. */
export function scopeAgentWorkspace(
  workspace: AgentWorkspace,
  current: () => boolean,
  signal?: AbortSignal
): AgentWorkspace {
  let capabilitySnapshot: Promise<AgentProjectCapabilities> | undefined
  function check() {
    if (signal?.aborted || !current())
      throw new Error('The project changed or the turn was stopped.')
  }
  const wrap =
    <A extends unknown[], R>(method: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      check()
      const result = await method(...args)
      check()
      return result
    }
  let reading = 0
  const readers: Array<() => void> = []
  const read = <A extends unknown[], R>(method: (...args: A) => Promise<R>) =>
    wrap(async (...args: A): Promise<R> => {
      if (reading >= 4)
        await new Promise<void>((resolve, reject) => {
          const admitted = () => {
            signal?.removeEventListener('abort', cancel)
            resolve()
          }
          const cancel = () => {
            const index = readers.indexOf(admitted)
            if (index < 0) return
            readers.splice(index, 1)
            signal?.removeEventListener('abort', cancel)
            reject(new Error('The project changed or the turn was stopped.'))
          }
          readers.push(admitted)
          signal?.addEventListener('abort', cancel, { once: true })
          if (signal?.aborted) cancel()
        })
      else reading++
      try {
        check()
        return await method(...args)
      } finally {
        const next = readers.shift()
        if (next) next()
        else reading--
      }
    })
  return {
    ...(workspace.semantic
      ? {
          semantic: {
            ...workspace.semantic,
            rename: read((...args) => workspace.semantic!.rename(...args)),
            actions: read((...args) => workspace.semantic!.actions(...args)),
            apply: wrap((id, owns) =>
              workspace.semantic!.apply(id, () => current() && (owns?.() ?? true))
            )
          }
        }
      : {}),
    isCurrent: () => !signal?.aborted && current(),
    ...(workspace.inspection
      ? {
          inspection: {
            feature: read((...args) => workspace.inspection!.feature(...args)),
            references: read((...args) => workspace.inspection!.references(...args))
          }
        }
      : {}),
    readText: read(path => workspace.readText(path)),
    listDirectory: read(path => workspace.listDirectory(path)),
    listFiles: read(() => workspace.listFiles()),
    search: read(query => workspace.search(query)),
    ...(workspace.capabilities
      ? { capabilities: wrap(() => (capabilitySnapshot ??= workspace.capabilities!())) }
      : {}),
    writeBytes: wrap((path, bytes) => workspace.writeBytes(path, bytes)),
    ...(workspace.readBytes ? { readBytes: read(path => workspace.readBytes!(path)) } : {}),
    ...(workspace.writeImage
      ? {
          writeImage: wrap((path, bytes, expected) => workspace.writeImage!(path, bytes, expected))
        }
      : {}),
    ...(workspace.writeStructure
      ? {
          writeStructure: wrap((path, bytes, expected) =>
            workspace.writeStructure!(path, bytes, expected)
          )
        }
      : {}),
    writeText: wrap((path, contents, expected) => workspace.writeText(path, contents, expected)),
    remove: wrap(path => workspace.remove(path)),
    diagnostics: read(() => workspace.diagnostics()),
    ...(workspace.introduced
      ? { introduced: read((full?: boolean) => workspace.introduced!(full)) }
      : {}),
    ...(workspace.changedPaths ? { changedPaths: read(() => workspace.changedPaths!()) } : {}),
    build: wrap(() => workspace.build()),
    ...(workspace.shellFolder ? { shellFolder: wrap(() => workspace.shellFolder!()) } : {}),
    gitStatus: read(() => workspace.gitStatus()),
    gitDiff: read(path => workspace.gitDiff(path)),
    ...(workspace.batch
      ? {
          batch: {
            ...workspace.batch,
            apply: wrap((edits, admitted, guards) =>
              workspace.batch!.apply(edits, () => current() && (admitted?.() ?? true), guards)
            )
          }
        }
      : {}),
    ...(workspace.features
      ? {
          features: {
            kinds: () => {
              check()
              return workspace.features!.kinds()
            },
            list: read((kind, source) => workspace.features!.list(kind, source)),
            inspect: read(base => workspace.features!.inspect(base)),
            plan: read(request => workspace.features!.plan(request)),
            commit: wrap((plan, options) =>
              workspace.features!.commit(plan, {
                ...options,
                isCurrent: () => current() && (options?.isCurrent?.() ?? true)
              })
            ),
            vanillaAvailable: read(() => workspace.features!.vanillaAvailable()),
            sourceOf: path => {
              check()
              return workspace.features!.sourceOf(path)
            }
          }
        }
      : {}),
    ...(workspace.modelCommands ? { modelCommands: read(() => workspace.modelCommands!()) } : {}),
    ...(workspace.visuals ? { visuals: read(id => workspace.visuals!(id)) } : {}),
    ...(workspace.textures ? { textures: read(() => workspace.textures!()) } : {}),
    ...(workspace.images ? { images: read(() => workspace.images!()) } : {}),
    ...(workspace.knowledge
      ? {
          knowledge: {
            schemaModels: read((path, source, pointers, recursive) =>
              workspace.knowledge!.schemaModels(path, source, pointers, recursive)
            ),
            request: read(request => workspace.knowledge!.request(request))
          }
        }
      : {})
  }
}
