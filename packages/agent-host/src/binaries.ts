import type { AgentProviderId } from './protocol'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

const overrides = { codex: 'SALP_AGENT_CODEX', claude: 'SALP_AGENT_CLAUDE' } as const

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * First executable `name` on `path`. Windows only accepts `.exe`: `.cmd` shims cannot be spawned
 * without a shell, and the providers' installers ship real executables.
 */
export function findOnPath(
  name: string,
  path = process.env.PATH ?? '',
  platform = process.platform
): string | null {
  const file = platform === 'win32' ? `${name}.exe` : name
  for (const directory of path.split(delimiter)) {
    if (!directory) continue
    const candidate = join(directory, file)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/**
 * Where Codex lives when no `codex` is on `PATH`. macOS: embedded in the ChatGPT desktop app. Windows:
 * OpenAI's standalone installer directory (the Store app's copy sits in a locked, versioned
 * `WindowsApps` folder and does not survive being launched from elsewhere). Linux has no desktop app,
 * and its CLI installs land on the usual `PATH` directories. These are fallbacks after `PATH`, never a
 * replacement. Claude Code has no equivalent: it is only run from the user's own CLI install.
 */
export function appBundledBinaries(
  provider: AgentProviderId,
  platform = process.platform,
  home = homedir(),
  applications = ['/Applications', join(home, 'Applications')],
  localAppData = process.env.LOCALAPPDATA
): string[] {
  if (provider !== 'codex') return []
  if (platform === 'darwin') {
    return applications
      .map(directory => join(directory, 'ChatGPT.app/Contents/Resources/codex-cli/bin/codex'))
      .filter(isExecutable)
  }
  if (platform === 'win32' && localAppData)
    return [join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')].filter(
      isExecutable
    )
  return []
}

/**
 * Salp uses the Claude Code and Codex the user already installed, like the CLIs themselves do.
 * `SALP_AGENT_CODEX` / `SALP_AGENT_CLAUDE` pick a specific executable; otherwise `PATH` decides,
 * then (Codex only) the ChatGPT app's embedded copy or the Windows standalone install. The desktop shell supplies a `PATH`
 * that includes the user's login-shell directories, never a webview request.
 */
export function providerBinary(
  provider: AgentProviderId,
  bundled: (provider: AgentProviderId) => string[] = appBundledBinaries
): string {
  const supplied = process.env[overrides[provider]]
  if (supplied) return supplied
  const found = findOnPath(provider) ?? bundled(provider)[0]
  if (!found)
    throw new Error(
      provider === 'codex'
        ? 'Codex is not installed. Install the Codex CLI or the ChatGPT desktop app, then check again.'
        : 'Claude Code is not installed. Install the Claude Code CLI, then check again.'
    )
  return found
}

/** Whether a provider can be launched at all; availability checks must not throw. */
export function providerBinaryOrNull(
  provider: AgentProviderId,
  bundled?: (provider: AgentProviderId) => string[]
): string | undefined {
  try {
    return providerBinary(provider, bundled)
  } catch {
    return undefined
  }
}
