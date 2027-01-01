import { openServiceWorldSession, type WorldPreviewSession } from './worldPreview'
import { createWorkerServiceClient } from './workerServiceTransport'
import { toScaffoldRequest } from './scaffold'
import { deliverBedrockDataToWorker } from './bedrockDataShare'
import { createWorkerRpc } from './workerRpc'
import { assertSalpCapabilities, HostFailure, hostErrorFromUnknown } from './protocol'
import type {
  BuildOptions,
  ProjectSession,
  SalpCapabilities,
  ScaffoldOptions,
  ScaffoldCatalog,
  ScaffoldResult
} from './contracts'

export async function loadWebCapabilities(): Promise<SalpCapabilities> {
  try {
    const { languageCapabilities } = await import('./languageOps')
    const capabilities = await languageCapabilities()
    assertSalpCapabilities(capabilities)
    return capabilities
  } catch (error) {
    throw new HostFailure(hostErrorFromUnknown(error, 'protocol-mismatch'))
  }
}

export async function openWebProjectSession(
  root: FileSystemDirectoryHandle,
  options?: BuildOptions & { lazy?: boolean }
): Promise<ProjectSession> {
  const { openWorkerProjectSession } = await import('./projectBuildWorker')
  return openWorkerProjectSession(root, options)
}

export async function scaffoldWebProject(
  root: FileSystemDirectoryHandle,
  options: ScaffoldOptions
): Promise<ScaffoldResult> {
  const { languageScaffoldProject } = await import('./languageOps')
  return languageScaffoldProject(root, toScaffoldRequest(options))
}

export async function loadScaffoldCatalog(): Promise<ScaffoldCatalog> {
  const { languageScaffoldCatalog } = await import('./languageOps')
  return languageScaffoldCatalog()
}

/** A dedicated worker keeps LevelDB and mesh decoding off the UI thread. */
export async function openWebWorldSession(
  root: FileSystemDirectoryHandle,
  worldPath: string,
  _worldRoots: readonly string[] | null = null
): Promise<WorldPreviewSession> {
  if (typeof Worker === 'undefined')
    throw new Error('World preview requires Workers — in-process WASM world sessions are banned')
  const worker = new Worker(new URL('./worldSession.worker.ts', import.meta.url), {
    type: 'module'
  })
  deliverBedrockDataToWorker(worker)
  const rpc = createWorkerRpc(worker, 'World session worker')
  const client = createWorkerServiceClient(rpc, root, 'projectPath')
  return openServiceWorldSession(client, '', worldPath, {
    // The world worker meshes and decodes in one call, then transfers the outcomes.
    chunks: request => client.requestDecoded({ domain: 'world', request }, 'worldChunks'),
    regions: request => client.requestDecoded({ domain: 'world', request }, 'worldRegions'),
    release: () => rpc.dispose()
  })
}
