import {
  STORAGE_AREAS,
  type SERVICE_ROUTES,
  type ExtensionInfo,
  type ExtensionList,
  type ExtensionRequest,
  type ExtensionResponse,
  type ExtensionTheme
} from '@salplabs/protocol'
import type { OpenedProject } from './contracts'
import { getOpfsRoot } from './directoryHandles'
import { detectRuntimeKind } from './runtimeKind'
import { statelessRequest } from './runtimeService'

type ThemeColorValue = string | Record<string, string>

/** A theme file. Salp checks it before an extension lists it. */
export type ThemeDocument = {
  schemaVersion: 1
  mode: 'light' | 'dark'
  ui: Record<string, ThemeColorValue>
  editor: {
    background: string
    foreground: string
    selection: string
    activeLine: string
    cursor: string
    gutter: string
    /** Underline of clickable document links; defaults to the UI accent. */
    link?: string
    syntax: Record<string, string>
    /** Bracket pair colors by nesting depth, outermost first; deeper pairs cycle. */
    brackets?: string[]
  }
  /**
   * Soft light behind the workbench chrome: `glow` sits top-left, `glowFar` bottom-right.
   * `transparent` turns one off. `salp` and `salpFar` color the salp chain of the welcome screen
   * from top to bottom, and default to the opaque colors of the glows.
   */
  chrome?: Partial<Record<'glow' | 'glowFar' | 'salp' | 'salpFar', string>>
}

export type ExtensionLanguageIndentation = {
  /** A space-based indentation width. */
  width: number
  increaseAfter?: string[]
  onEnter?: {
    continuePrefix: string
    literalBlockMarkers?: string[]
    literalBlockModifiers?: string
    literalIndentDigits?: boolean
    multilineQuotes?: ('single' | 'double')[]
    flowBrackets?: string[]
    valuePrefixes?: string[]
  }
}

export type InstalledExtension = Omit<ExtensionInfo, 'themes'> & {
  themes: (Omit<ExtensionTheme, 'document'> & { document: ThemeDocument })[]
}
export type InstalledExtensions = Omit<ExtensionList, 'extensions'> & {
  extensions: InstalledExtension[]
}

/** Requests with a project read it, and trust answers belong to it. */
type ProjectRequest = Extract<ExtensionRequest, { rootPath?: unknown }>
type Kind = ExtensionRequest['type']
type Unaddressed<T extends Kind> = Omit<Extract<ExtensionRequest, { type: T }>, 'rootPath'>
type Answer<T extends Kind> = Extract<
  ExtensionResponse,
  { type: (typeof SERVICE_ROUTES)['extension'][T][number] }
>
/** What changes the store. Not all browsers let its engine lock a file for other tabs. */
const STORE_CHANGES: readonly Kind[] = ['install', 'remove', 'trust', 'acceptNotice']
type ExtensionProject = Pick<OpenedProject, 'id' | 'origin' | 'locationKey'>

/** Ask about extensions, those of `project` included if it is given. */
export async function extensionRequest<T extends Kind>(
  request: { type: T } & Unaddressed<T>,
  project?: ExtensionProject | null
): Promise<Answer<T>> {
  const body = request as unknown as ProjectRequest
  const locks = detectRuntimeKind() === 'tauri' ? undefined : globalThis.navigator?.locks
  const response =
    locks && STORE_CHANGES.includes(request.type)
      ? await locks.request('salp-extension-store', () => send(body, project))
      : await send(body, project)
  return response as Answer<T>
}

async function send(request: ProjectRequest, project?: ExtensionProject | null) {
  if (!project) return statelessRequest({ domain: 'extension', request })
  const { projectServices } = await import('./projectServices')
  const services = await projectServices(project, { reuseSession: true })
  return services.request({
    domain: 'extension',
    request: { ...request, rootPath: services.root }
  })
}

const NOTHING_INSTALLED: InstalledExtensions = {
  extensions: [],
  missing: [],
  global: {},
  scriptsNeedTrust: false,
  scriptsTrusted: null,
  noticeAccepted: false
}

/** The extensions of `project`, or those for all projects. */
export async function listExtensions(
  project?: ExtensionProject | null
): Promise<InstalledExtensions> {
  // The library doesn't need an engine to know that nothing is installed.
  if (!project && detectRuntimeKind() !== 'tauri' && !(await hasBrowserStore()))
    return NOTHING_INSTALLED
  const { type: _type, ...list } = await extensionRequest({ type: 'list' }, project)
  return list as unknown as InstalledExtensions
}

async function hasBrowserStore(): Promise<boolean> {
  try {
    let folder = await getOpfsRoot()
    for (const name of ['salp', ...STORAGE_AREAS.installedExtensions.path.split('/')])
      folder = await folder.getDirectoryHandle(name)
    await folder.getFileHandle('index.json')
    return true
  } catch {
    return false
  }
}
