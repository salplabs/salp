import { createAgentInspectionHost } from './ideAgentInspection'

import { createAgentSemanticHost } from './ideAgentSemantics'

import { captureProjectCapabilities } from './projectCapabilities'

import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { FeaturePlanner } from '~/shared/featurePlanning'
import { createAgentFeatureHost } from './featureAgentHost'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { useLanguageService } from '~/composables/useLanguageService'
import type { SidebarHost } from '~/shared/sidebarHost'
import type { LanguageServerConnection, OpenedProject } from '@salpland/ide-runtime/protocol'
import type { ProjectOperation } from '~/utils/projectOperation'
import {
  requestKnowledge,
  requestLightningFind,
  vanillaQueries,
  requestWorldBlocks
} from '@salpland/ide-runtime/browser'
import {
  listProjectDrafts,
  openProjectDraft,
  type ProjectDraft
} from '@salpland/ide-runtime/browser/drafts'
import { layeredFiles, releaseFor } from '~/shared/preview/layeredFiles'
import type { GeometrySources } from './visualToolkit'
import { ideContributions } from '~/workbench/editor/ideComposition'
import { requestDraftJsonEditorModels } from '~/workbench/lsp/requestDraftJsonEditorModels'
import { decodeImageBytes, encodeImageBytes } from '~/shared/image/imageCodec'
import type { AgentProject } from './workspace'
import { createAgentDraft, draftIdOf, type AgentDraft } from './drafts'
import { renderImage, renderTexturePreview } from './textureRender'

export type IdeAgentWorkspaceOptions = {
  captureOperation: (ownsRequest?: () => boolean) => ProjectOperation | null
  documents: IdeDocuments
  sidebarHost: Pick<SidebarHost, 'readText'>
  listProjectFiles: (project: OpenedProject) => Promise<string[]>
  findProjectMatches: ReturnType<typeof useIdeProjectCommands>['findProjectMatches']
  languageService: Pick<ReturnType<typeof useLanguageService>, 'connection'> &
    Partial<Pick<ReturnType<typeof useLanguageService>, 'indexReady' | 'indexError'>>
  /** Create Feature's planner, for ListFeatures and CreateFeature. */
  featurePlanner?: FeaturePlanner
}

/** Semantic questions come in bursts; analysis of a draft is not kept between them. */
const DRAFT_ANALYSIS_IDLE = 60_000

/** The agent adapts captured project operations to its tool contract. */
export function createIdeAgentWorkspace(options: IdeAgentWorkspaceOptions): AgentProject {
  const { documents, sidebarHost, languageService, featurePlanner } = options
  /**
   * Layered geometry lookups, as previews resolve them: identifier finds
   * over the project and the selected release, reads through buffers,
   * project files and vanilla.
   */
  function geometrySources(): GeometrySources {
    const reader = layeredFiles({
      readText: async (path: string) => {
        const text = await sidebarHost.readText(path)
        if (text === null)
          throw Object.assign(new Error(`Missing file ${path}`), { code: 'not-found' })
        return text
      }
    })
    return {
      readText: path => reader.readText!(path),
      requestLightningFind: async params => {
        const connection = languageService.connection[0]()
        return connection
          ? requestLightningFind(connection, { ...params, vanilla: await releaseFor(undefined) })
          : []
      }
    }
  }
  function captureAgentOperation(ownsRequest?: () => boolean) {
    const operation = options.captureOperation(ownsRequest)
    if (!operation) throw new Error('No project is open.')
    return operation
  }
  const live: Omit<AgentProject, 'drafts'> = {
    async capabilities() {
      const contributions = ideContributions()
      const operation = captureAgentOperation(() => ideContributions() === contributions)
      const error = languageService.indexError?.()
      const connected = !!languageService.connection[0]()
      const ready = connected && (languageService.indexReady?.[0]() ?? true)
      return operation.run(() =>
        captureProjectCapabilities({
          toolkitIds: contributions.listAgentToolkitIds(),
          featureKinds: featurePlanner?.kinds().map(kind => kind.id) ?? [],
          ...(featurePlanner ? { vanillaFeatures: () => featurePlanner.vanillaAvailable() } : {}),
          analysis: ready
            ? { state: 'ready' }
            : error
              ? { state: 'unavailable', reason: error.slice(0, 512) }
              : { state: 'pending', reason: 'Language analysis is connecting or indexing.' },
          native: operation.project.origin === 'native',
          knowledge: operation.project.origin === 'native' || typeof fetch === 'function',
          ...(operation.project.git ? { git: () => operation.project.git!.status() } : {})
        })
      )
    },
    readText: path => sidebarHost.readText(path),
    async listDirectory(path) {
      return captureAgentOperation().fs.list(path)
    },
    async listFiles() {
      const operation = captureAgentOperation()
      return [...(await operation.run(() => options.listProjectFiles(operation.project)))]
    },
    async search(query) {
      const operation = captureAgentOperation()
      const matches = await operation.run(() =>
        options.findProjectMatches({
          pattern: query.pattern,
          caseSensitive: query.caseSensitive,
          regex: true,
          wholeWord: false,
          includeGlobs: [...query.includeGlobs],
          excludeGlobs: []
        })
      )
      return matches.map(match => ({
        path: match.path,
        line: match.line,
        column: match.column,
        preview: match.preview
      }))
    },
    async readBytes(path) {
      const operation = captureAgentOperation()
      return (await operation.fs.exists(path)) ? await operation.fs.readBytes(path) : null
    },
    async modelCommands() {
      const contributions = ideContributions()
      const operation = captureAgentOperation(() => ideContributions() === contributions)
      const toolkit = await operation.run(() => contributions.loadAgentToolkit('model-commands'))
      return toolkit?.id === 'model-commands' ? toolkit : undefined
    },
    async textures() {
      const contributions = ideContributions()
      const operation = captureAgentOperation(() => ideContributions() === contributions)
      const toolkit = await operation.run(() => contributions.loadAgentToolkit('texture'))
      return toolkit?.id === 'texture'
        ? {
            toolkit,
            decode: (path: string, bytes: Uint8Array) => decodeImageBytes(path, bytes),
            encode: (path: string, image: ImageData) => encodeImageBytes(path, image),
            render: renderTexturePreview
          }
        : undefined
    },
    async images() {
      return {
        decode: (path: string, bytes: Uint8Array) => decodeImageBytes(path, bytes),
        render: renderImage
      }
    },
    async visuals(id) {
      const contributions = ideContributions()
      const operation = captureAgentOperation(() => ideContributions() === contributions)
      const toolkit = await operation.run(() => contributions.loadAgentToolkit(id))
      return toolkit &&
        (toolkit.id === 'model' || toolkit.id === 'particle' || toolkit.id === 'structure')
        ? {
            toolkit,
            ...(toolkit.id !== 'structure' ? { geometrySources: geometrySources() } : {}),
            ...(toolkit.id === 'structure'
              ? {
                  // The layered index's library; the release's alone before it is ready.
                  requestWorldBlocks: async () => {
                    const connection = languageService.connection[0]()
                    const vanilla = await releaseFor(undefined)
                    if (!connection && !vanilla) throw new Error('No block library is available.')
                    return operation.run(() =>
                      requestWorldBlocks(connection ?? vanillaQueries, vanilla)
                    )
                  }
                }
              : {}),
            isCurrent: operation.isCurrent,
            revision: path =>
              JSON.stringify([
                operation.controller.storageRevision,
                documents.resources
                  .forPath(path)
                  .map(resource => [resource.identity, resource.revision.value])
              ]),
            async readBytes(path) {
              for (const resource of documents.resources.forPath(path)) {
                await operation.run(() => resource.flush?.())
                if (resource.captureRecovery) {
                  const captured = await operation.run(() => resource.captureRecovery!())
                  const value = captured.find(entry => entry.path === path)
                  if (value) return new Uint8Array(value.bytes)
                }
                if (
                  resource.kind === 'binary' &&
                  resource.sourcePaths?.length === 1 &&
                  resource.sourcePaths[0] === path
                ) {
                  const binary =
                    resource as import('~/workbench/resources/editorResources').BinaryResource<unknown>
                  return new Uint8Array(await operation.run(() => binary.captureDraft()))
                }
                if (resource.hasUnsavedChanges?.() || resource.dirty.value)
                  throw new Error(
                    `Cannot capture the effective bytes for ${path}; the resource has unsaved changes.`
                  )
              }
              return (await operation.fs.exists(path)) ? operation.fs.readBytes(path) : null
            },
            decode: (path: string, bytes: Uint8Array) =>
              operation.run(() => decodeImageBytes(path, bytes)),
            render: (frames, cell) =>
              operation.run(() =>
                renderTexturePreview({ tiles: [...frames], scale: 1, grid: false, cell })
              )
          }
        : undefined
    },
    async gitStatus() {
      const operation = options.captureOperation()
      const git = operation?.project.git
      if (!operation || !git) return 'This project has no Git repository.'
      const status = await operation.run(() => git.status())
      if (!status.available || !status.isRepository)
        return status.message ?? 'Not a Git repository.'
      const lines = [`On branch ${status.branch ?? (status.detached ? '(detached)' : '(unknown)')}`]
      for (const entry of status.entries.slice(0, 80))
        lines.push(`${entry.indexStatus}${entry.worktreeStatus} ${entry.path}`)
      if (status.entries.length > 80) lines.push(`…${status.entries.length - 80} more`)
      return lines.join('\n')
    },
    async gitDiff(path) {
      const operation = options.captureOperation()
      const git = operation?.project.git
      if (!operation || !git) return 'This project has no Git repository.'
      const diff = await operation.run(() => git.diff(path))
      const body = diff.patch || ''
      if (!body) return path ? `No diff for ${path}.` : 'No diff.'
      return body.length > 20_000 ? `${body.slice(0, 20_000)}\n…[truncated]` : body
    },
    knowledge: {
      /**
       * Analyse an isolated document with the same path suffix so the language server picks the right file type and
       * format_version. It is opened and closed around the query and never touches disk or Problems.
       */
      async schemaModels(path, source, pointers, recursive) {
        const lsp = languageService.connection[0]()
        if (!lsp) throw new Error('Language analysis is not running yet. Retry in a moment.')
        const operation = captureAgentOperation(() => languageService.connection[0]() === lsp)
        await operation.run(() => lsp.ready)
        return operation.run(() =>
          requestDraftJsonEditorModels(lsp, path, source, pointers, {
            recursive,
            skipValidation: true,
            signal: operation.signal
          })
        )
      },
      request: request => requestKnowledge(request)
    },
    ...(featurePlanner
      ? {
          features: createAgentFeatureHost(featurePlanner, {
            documents,
            captureOperation: options.captureOperation
          })
        }
      : {})
  }

  /** Language analysis of one draft, opened when a tool asks for it and closed once it is old. */
  function draftAnalysis(draft: ProjectDraft) {
    let connection: LanguageServerConnection | null = null
    let opening: Promise<LanguageServerConnection> | null = null
    let idle: ReturnType<typeof setTimeout> | undefined
    function retire() {
      clearTimeout(idle)
      const closing = opening
      connection = null
      opening = null
      void closing?.then(opened => opened.dispose()).catch(() => {})
    }
    async function ready() {
      clearTimeout(idle)
      idle = setTimeout(retire, DRAFT_ANALYSIS_IDLE)
      const request = (opening ??= draft.language())
      try {
        const opened = await request
        if (opening === request) connection = opened
      } catch (error) {
        if (opening === request) opening = null
        throw error
      }
    }
    return { retire, ready, connection: () => connection }
  }

  function openDraft(threadId: string, title: string, over?: AgentDraft) {
    const operation = captureAgentOperation()
    const draft = openProjectDraft(operation.project, {
      id: draftIdOf(threadId),
      title,
      ...(over?.stored ? { over: over.stored } : {})
    })
    const analysis = draftAnalysis(draft)
    let revision = 0
    return createAgentDraft({
      draft,
      live,
      onChange() {
        revision++
        analysis.retire()
      },
      extend(files) {
        const capture = (ownsRequest?: () => boolean) => {
          const captured = captureAgentOperation(ownsRequest)
          return Object.assign(captured, {
            fs: {
              ...captured.fs,
              exists: async (path: string) => (await draft.readBytes(path)) !== null
            }
          })
        }
        const semantic = createAgentSemanticHost({
          capture,
          connection: analysis.connection,
          readText: files.readText,
          applyTextEdits: (edits, isCurrent) => files.batch!.apply(edits, isCurrent)
        })
        const inspection = createAgentInspectionHost({ capture, connection: analysis.connection })
        const analysed =
          <A extends unknown[], R>(method: (...args: A) => Promise<R>) =>
          async (...args: A) => {
            await analysis.ready()
            return method(...args)
          }
        return {
          semantic: {
            rename: analysed(semantic.rename),
            actions: analysed(semantic.actions),
            apply: semantic.apply
          },
          inspection: {
            feature: analysed(inspection.feature),
            references: analysed(inspection.references)
          },
          async visuals(id) {
            const host = await live.visuals?.(id)
            if (!host) return undefined
            const { geometrySources: project } = host
            return {
              ...host,
              ...(project
                ? {
                    geometrySources: {
                      ...project,
                      readText: async (path: string) =>
                        (await draft.readText(path)) ?? project.readText(path)
                    }
                  }
                : {}),
              revision: path => `${draft.id}:${revision}:${host.revision?.(path) ?? 0}`,
              readBytes: draft.readBytes
            }
          }
        }
      }
    })
  }

  return {
    ...live,
    drafts: {
      open: openDraft,
      list: () => listProjectDrafts(captureAgentOperation().project)
    }
  }
}
