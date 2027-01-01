import { createSignal, onCleanup, untrack } from '@solidjs/signals'
import { parseIdeProjectConfig } from '@salplabs/ide-runtime/browser'
import { BUILT_IN_PROFILES, type ProfileSummary } from '~/shared/buildProfiles'
import { bedrockFileType } from '~/utils/bedrockFileTypes'
import { resolveFileIcon } from '~/utils/packAppearance'
import type { ProjectLifetime, ProjectSelection } from '~/utils/projectOperation'

export type ProjectConfig = ReturnType<typeof useProjectConfig>

/** What the IDE needs from `config.json` of the open project. */
export function useProjectConfig({
  workspace,
  lifetime
}: {
  workspace: Pick<ProjectSelection, 'subscribeProjectChange'>
  lifetime: ProjectLifetime
}) {
  const [packRoots, setPackRoots] = createSignal<Record<string, string>>({
    behaviorPack: 'BP',
    resourcePack: 'RP'
  })
  const [projectNamespace, setProjectNamespace] = createSignal<string | null>(null)
  /** Spaces per level of the project's JSON (`salp.format.indent`); null for tabs. */
  const [indentSpaces, setIndentSpaces] = createSignal<number | null>(null)
  const [buildProfiles, setBuildProfiles] =
    createSignal<readonly ProfileSummary[]>(BUILT_IN_PROFILES)
  /**
   * Whether `buildProfiles` holds the open project's own `config.json`
   * profiles (`loaded`), or that file couldn't give them since it opened
   * (`invalid`), so the list is still the built-ins.
   */
  const [profilesState, setProfilesState] = createSignal<'loading' | 'loaded' | 'invalid'>(
    'loading'
  )

  function resolveProjectFileIcon(path: string, fileType = bedrockFileType(path)) {
    return resolveFileIcon(path, packRoots(), fileType)
  }

  async function refreshProjectContext(savedSource?: string) {
    const operation = lifetime.capture()
    if (!operation) return
    try {
      const source = savedSource ?? (await operation.readText('config.json'))
      const config = await operation.run(() => parseIdeProjectConfig(source))
      setProjectNamespace(() => config.namespace?.trim() || null)
      setIndentSpaces(() => config.indentSpaces ?? null)
      if (config.profiles?.length) {
        setBuildProfiles(() => config.profiles)
        setProfilesState('loaded')
      } else invalidProfiles()
      const roots: Record<string, string> = {}
      for (const [id, root] of Object.entries(config.packs ?? {})) {
        roots[id] = String(root).replace(/^\.\//, '').replace(/\/$/, '')
      }
      if (Object.keys(roots).length > 0) setPackRoots(() => roots)
    } catch {
      // Keep the last valid context while a project is being edited.
      if (operation.isCurrent()) invalidProfiles()
    }
  }

  /** Mid-edit, the last profiles stay; a project opened that way has none yet. */
  function invalidProfiles() {
    if (untrack(profilesState) === 'loading') setProfilesState('invalid')
  }

  onCleanup(
    workspace.subscribeProjectChange(() => {
      setPackRoots(() => ({ behaviorPack: 'BP', resourcePack: 'RP' }))
      setProjectNamespace(null)
      setIndentSpaces(null)
      setBuildProfiles(() => BUILT_IN_PROFILES)
      setProfilesState('loading')
      void refreshProjectContext()
    })
  )

  return {
    packRoots,
    projectNamespace,
    indentSpaces,
    /** The project's build profiles, resolved by Rust from `config.json`. */
    buildProfiles,
    profilesState,
    resolveProjectFileIcon,
    refreshProjectContext
  }
}
