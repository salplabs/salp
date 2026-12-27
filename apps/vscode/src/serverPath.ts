import { existsSync } from 'node:fs'
import { join } from 'node:path'

type ServerSource = 'configured' | 'bundled' | 'path' | 'workspace'

export function platformBinaryName(platform = process.platform): string {
  return platform === 'win32' ? 'salp.exe' : 'salp'
}

/** Resolve the Salp executable: explicit setting, bundled binary, workspace builds, then PATH. */
export function resolveServerCommand(
  extensionPath: string,
  configuredPath = 'salp',
  workspaceFolders: readonly string[] = [],
  platform = process.platform,
  searchBuilds = true
): { command: string; source: ServerSource } {
  if (configuredPath !== 'salp') {
    const folder = workspaceFolders[0]
    const command = folder
      ? configuredPath.replaceAll('${workspaceFolder}', () => folder)
      : configuredPath
    return { command, source: 'configured' }
  }

  const binaryName = platformBinaryName(platform)
  const bundled = join(extensionPath, 'bin', binaryName)
  if (existsSync(bundled)) {
    return { command: bundled, source: 'bundled' }
  }

  for (const folder of searchBuilds ? workspaceFolders : []) {
    for (const candidate of [
      join(folder, 'target', 'debug', binaryName),
      join(folder, 'target', 'release', binaryName)
    ]) {
      if (existsSync(candidate)) {
        return { command: candidate, source: 'workspace' }
      }
    }
  }

  return { command: configuredPath, source: 'path' }
}
