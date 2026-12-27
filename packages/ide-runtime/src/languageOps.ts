import type {
  FileToClassify,
  KnowledgeRequest,
  Request,
  ScaffoldRequest,
  StructureCreateRequest,
  StructureEditInput,
  WorldGenerator
} from '@salpland/protocol'
import { deliverBedrockDataToWorker } from './bedrockDataShare'
import { shareWorkspaceWasmWithWorker } from './wasmModuleShare'
import { createWorkerRpc, type WorkerRpc } from './workerRpc'
import { createWorkerServiceClient } from './workerServiceTransport'
import { servicePayload, type ServiceClient } from './serviceClient'
import { normalizeStructurePreview } from './structureService'

let worker: WorkerRpc | null = null
let sharedLanguageClient: ServiceClient | null = null

/**
 * Reuse an already-running web LSP worker for stateless language/project ops
 * so startup never spawns a duplicate language worker.
 */
export function registerActiveLanguageWorkerClient(client: ServiceClient): () => void {
  sharedLanguageClient = client
  return () => {
    if (sharedLanguageClient === client) sharedLanguageClient = null
  }
}

function statelessLanguageService(): ServiceClient {
  return sharedLanguageClient ?? languageService()
}

/** Clients capture one worker generation; retained sessions never follow a restart. */
export function languageService(
  root?: FileSystemDirectoryHandle,
  rootField: 'rootPath' | 'path' = 'rootPath'
) {
  if (typeof Worker === 'undefined')
    throw new Error('Language WASM requires Workers — main-thread WASM loading is banned')
  if (!worker) {
    const spawned = new Worker(new URL('./languageOps.worker.ts', import.meta.url), {
      type: 'module'
    })
    deliverBedrockDataToWorker(spawned)
    shareWorkspaceWasmWithWorker(spawned)
    const active = createWorkerRpc(spawned, 'Language worker', () => {
      if (worker === active) worker = null
    })
    worker = active
  }
  return createWorkerServiceClient(worker, root, rootField)
}

export async function languageCapabilities(): Promise<unknown> {
  return servicePayload(
    await statelessLanguageService().request({
      domain: 'project',
      request: { type: 'capabilities' }
    })
  )
}
export function languageKnowledge(request: KnowledgeRequest) {
  return statelessLanguageService().request({ domain: 'knowledge', request })
}
export function languageVanilla<
  K extends Extract<Request, { domain: 'vanilla' | 'language' | 'storage' }>
>(request: K, signal?: AbortSignal) {
  return statelessLanguageService().request(request, signal)
}
/** The document buffer for `source`; open it with `openJsonBuffer`. */
export async function languageParseJsonc(source: string): Promise<Uint8Array> {
  return (
    await statelessLanguageService().request({
      domain: 'language',
      request: { type: 'parseJsonc', source }
    })
  ).buffer
}
export async function languageParseIdeProjectConfig(source: string) {
  return servicePayload(
    await statelessLanguageService().request({
      domain: 'project',
      request: { type: 'parseConfig', source }
    })
  )
}
export async function languageClassifyBedrockFiles(files: FileToClassify[]) {
  return (
    await statelessLanguageService().request({
      domain: 'language',
      request: { type: 'classifyFiles', files }
    })
  ).kinds
}
export async function languageVanillaBlockModels() {
  const { geometries, templates } = await statelessLanguageService().request({
    domain: 'language',
    request: { type: 'vanillaBlockModels' }
  })
  return { geometries, templates }
}
export async function languageParseTextureSet(source: string): Promise<unknown> {
  return (
    await statelessLanguageService().request({
      domain: 'language',
      request: { type: 'parseTextureSet', source }
    })
  ).value
}
export async function languageParseMcstructure(bytes: Uint8Array) {
  return normalizeStructurePreview(
    await languageService().request({
      domain: 'world',
      request: { type: 'parseStructure', contents: bytes }
    })
  )
}
export async function languageCreateMcstructure(options: StructureCreateRequest) {
  return (
    await languageService().request({
      domain: 'world',
      request: { type: 'createStructure', ...options }
    })
  ).contents
}
export async function languageCreateWorldLevelDat(levelName: string, generator: WorldGenerator) {
  return (
    await languageService().request({
      domain: 'world',
      request: { type: 'createLevelDat', levelName, generator }
    })
  ).contents
}
export async function languageApplyMcstructureEdits(
  bytes: Uint8Array,
  edits: StructureEditInput[]
) {
  return (
    await languageService().request({
      domain: 'world',
      request: { type: 'applyStructureEdits', contents: bytes, edits }
    })
  ).contents
}
export async function languageDiscoverProjectFiles(root: FileSystemDirectoryHandle) {
  return (
    await languageService(root).request({
      domain: 'fs',
      request: { type: 'discoverFiles', rootPath: '' }
    })
  ).paths
}
export async function languageScaffoldProject(
  root: FileSystemDirectoryHandle,
  options: ScaffoldRequest
) {
  return servicePayload(
    await languageService(root, 'path').request({
      domain: 'project',
      request: { type: 'scaffold', path: '', options }
    })
  )
}
export async function languageScaffoldCatalog() {
  return servicePayload(
    await languageService().request({ domain: 'hub', request: { type: 'scaffoldCatalog' } })
  )
}
/** Archives arrive as frame blobs beside their allocation metadata. */
export async function languageExport(
  root: FileSystemDirectoryHandle,
  request: Omit<import('@salpland/protocol').ExportRequest, 'path'>
): Promise<import('@salpland/protocol').ExportResult> {
  const { type: _type, ...result } = await languageService(root, 'path').request({
    domain: 'build',
    request: { type: 'export', ...request, path: '' }
  })
  return result
}
export async function languageImportMcaddon(
  root: FileSystemDirectoryHandle,
  bytes: Uint8Array,
  destination: string
) {
  return (
    await languageService(root).request({
      domain: 'fs',
      request: { type: 'importMcaddon', rootPath: '', destination, bytes }
    })
  ).paths
}

/** Test helper. */
export function resetLanguageOpsWorker(): void {
  worker?.fail(new Error('Language worker reset'))
}
