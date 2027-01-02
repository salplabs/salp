import type { ScaffoldRequest } from '@salplabs/protocol'
import { deliverBedrockDataToWorker } from './bedrockDataShare'
import { shareWorkspaceWasmWithWorker } from './wasmModuleShare'
import { createWorkerRpc, type WorkerRpc } from './workerRpc'
import { createWorkerServiceClient } from './workerServiceTransport'
import { servicePayload, type ServiceClient } from './serviceClient'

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

/** Workers that have a project open, and the root they know it by. */
const projectWorkers = new Map<string, { client: ServiceClient; root: string }>()

export function registerProjectLanguageWorker(
  projectId: string,
  client: ServiceClient,
  root: string
): () => void {
  const entry = { client, root }
  projectWorkers.set(projectId, entry)
  return () => {
    if (projectWorkers.get(projectId) === entry) projectWorkers.delete(projectId)
  }
}

export const projectLanguageWorker = (projectId: string) => projectWorkers.get(projectId)

export function statelessLanguageService(): ServiceClient {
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
  request: Omit<import('@salplabs/protocol').ExportRequest, 'path'>
): Promise<import('@salplabs/protocol').ExportResult> {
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
