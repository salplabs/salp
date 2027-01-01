import { getDirectoryHandle, loadCatalogMeta, queryHandlePermission } from './catalogStore'
import type { ProjectCatalogEntry, ProjectFileSystem } from './contracts'
import { getOpfsProjectsDir } from './directoryHandles'
import { createHandleFileSystem } from './handleFs'

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`
}

export const PROJECTS_LOCK = 'salp.opfs.projects'
export const setupLock = (name: string) => `salp.opfs.setup.${name}`
export const OPFS_PROJECT_LOCATION_PREFIX = 'opfs:projects/'

// Catalog reads and edits also run in browsers without Web Locks. OPFS
// creation still requires a cross-tab reservation, so paths cannot be reused
// by the app there.
export function withCatalogLock<T>(
  name: string,
  work: () => Promise<T>,
  mode: LockMode = 'exclusive'
) {
  return navigator.locks?.request ? navigator.locks.request(name, { mode }, work) : work()
}

export async function isCurrentProject(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>
) {
  const { projects } = await loadCatalogMeta()
  return projects.some(
    entry => entry.id === project.id && catalogLocationKey(entry) === catalogLocationKey(project)
  )
}

export function catalogLocationKey(
  project: Pick<ProjectCatalogEntry, 'origin' | 'locationKey'>
): string {
  return `${project.origin}:${project.locationKey}`
}

export function opfsProjectName(
  project: Pick<ProjectCatalogEntry, 'origin' | 'locationKey'>
): string | null {
  if (project.origin !== 'opfs' || !project.locationKey.startsWith(OPFS_PROJECT_LOCATION_PREFIX)) {
    return null
  }
  const name = project.locationKey.slice(OPFS_PROJECT_LOCATION_PREFIX.length)
  return name && !name.includes('/') ? name : null
}

/** Only a missing directory proves the project is gone. Storage access can fail temporarily. */
export async function resolveOpfsProjectHandle(
  name: string
): Promise<FileSystemDirectoryHandle | null> {
  try {
    const projects = await getOpfsProjectsDir(false)
    return await projects.getDirectoryHandle(name)
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') return null
    throw error
  }
}

export async function verifyProjectDirectory(
  stored: FileSystemDirectoryHandle,
  current: FileSystemDirectoryHandle
) {
  if (!(await stored.isSameEntry(current))) throw new Error('The project folder has been replaced.')
}

export async function resolveWebProjectDirectoryHandle(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>
): Promise<FileSystemDirectoryHandle | null> {
  const name = opfsProjectName(project)
  if (!name) return project.origin === 'opfs' ? null : getDirectoryHandle(project.id)
  // A stored handle can outlive a temporary outage, but also a deleted directory.
  const opfsHandle = await resolveOpfsProjectHandle(name).catch(async error => {
    const stored = await getDirectoryHandle(project.id)
    if (!stored) throw error
    return stored
  })
  if (!opfsHandle) return null
  // The folder may have been deleted and its path reused while storage
  // was opening. A same-path handle alone does not establish project identity.
  return withCatalogLock(
    PROJECTS_LOCK,
    async () => {
      const stored = await getDirectoryHandle(project.id)
      if (stored) await verifyProjectDirectory(stored, opfsHandle)
      return (await isCurrentProject(project)) ? opfsHandle : null
    },
    'shared'
  )
}

/**
 * File system for a catalog project when it is readable without user activation.
 * Returns `null` instead of prompting, so it is safe for background previews.
 */
export async function catalogProjectFileSystem(
  project: Pick<ProjectCatalogEntry, 'id' | 'origin' | 'locationKey'>
): Promise<ProjectFileSystem | null> {
  const handle = await resolveWebProjectDirectoryHandle(project)
  if (!handle) {
    return null
  }
  if (project.origin !== 'opfs' && (await queryHandlePermission(handle, 'read')) !== 'granted') {
    return null
  }
  return createHandleFileSystem(handle)
}
