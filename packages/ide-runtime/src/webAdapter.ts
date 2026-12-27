/**
 * Browser host facades that are not plain `Request` envelopes:
 * project/world/mcstructure sessions (workers + scene/lifecycle) and a few
 * contract reshapes (scaffold options, jigsaw/structure create shapes).
 * One-shot Language/World ops go through `languageOps` → service `dispatch`.
 */

import { toStructureCreateRequest } from './structureRequests'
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
import type { McStructureCreateOptions } from './mcstructure'
import type { McStructureSession } from './mcstructure'
import { openServiceStructureSession } from './structureService'
import type { WorldGenerator } from './worldCreation'
import type * as LanguageOps from './languageOps'

export const classifyWebBedrockFiles: typeof LanguageOps.languageClassifyBedrockFiles = async (
  ...args
) => {
  const { languageClassifyBedrockFiles } = await import('./languageOps')
  return languageClassifyBedrockFiles(...args)
}

export const vanillaWebBlockModels: typeof LanguageOps.languageVanillaBlockModels = async (
  ...args
) => {
  const { languageVanillaBlockModels } = await import('./languageOps')
  return languageVanillaBlockModels(...args)
}

export const parseWebTextureSet: typeof LanguageOps.languageParseTextureSet = async (...args) => {
  const { languageParseTextureSet } = await import('./languageOps')
  return languageParseTextureSet(...args)
}

export const parseWebMcstructure: typeof LanguageOps.languageParseMcstructure = async (...args) => {
  const { languageParseMcstructure } = await import('./languageOps')
  return languageParseMcstructure(...args)
}

export const applyWebMcstructureEdits: typeof LanguageOps.languageApplyMcstructureEdits = async (
  ...args
) => {
  const { languageApplyMcstructureEdits } = await import('./languageOps')
  return languageApplyMcstructureEdits(...args)
}

export const discoverWebProjectFiles: typeof LanguageOps.languageDiscoverProjectFiles = async (
  ...args
) => {
  const { languageDiscoverProjectFiles } = await import('./languageOps')
  return languageDiscoverProjectFiles(...args)
}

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

export async function createWebMcstructure(options: McStructureCreateOptions): Promise<Uint8Array> {
  const { languageCreateMcstructure } = await import('./languageOps')
  return languageCreateMcstructure(toStructureCreateRequest(options))
}

export async function createWebWorldLevelDat(
  levelName: string,
  generator: WorldGenerator
): Promise<Uint8Array> {
  const { languageCreateWorldLevelDat } = await import('./languageOps')
  return languageCreateWorldLevelDat(levelName, generator)
}

export async function openWebMcstructureSession(bytes: Uint8Array): Promise<McStructureSession> {
  const { languageService } = await import('./languageOps')
  return openServiceStructureSession(languageService(), bytes)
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
