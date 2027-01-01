import type { OpenedProject } from './contracts'
import { resolveWebProjectDirectoryHandle } from './webProjectLocation'

/**
 * Return the authoritative authored-file set for an opened project.
 *
 * Both hosts call the same Rust `salp_project` discovery implementation;
 * callers must not recursively walk the project filesystem themselves.
 */
export async function discoverProjectFiles(
  project: Pick<OpenedProject, 'id' | 'origin' | 'locationKey'>
): Promise<string[]> {
  if (project.origin === 'native') {
    const { discoverNativeProjectFiles } = await import('./tauriAdapter')
    return discoverNativeProjectFiles(project.locationKey)
  }

  const handle = await resolveWebProjectDirectoryHandle(project)
  if (!handle) {
    throw new Error('Project folder permission is unavailable.')
  }
  const { languageService } = await import('./languageOps')
  return (
    await languageService(handle).request({
      domain: 'fs',
      request: { type: 'discoverFiles', rootPath: '' }
    })
  ).paths
}
