import { createEffect, createMemo, createSignal, untrack, type Accessor } from '@solidjs/signals'
import type {
  BuildStats,
  MachineSettings,
  MachineTarget,
  MinecraftEdition,
  MinecraftInstall
} from '@salplabs/protocol'
import { hostErrorFromUnknown, isCancellation } from '@salplabs/ide-runtime/protocol'
import { SerialQueue } from '@salplabs/task-queue'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { NotificationSink } from '~/shell/notifications/notifications'

/** This computer's setting for one edition. */
export type MinecraftSyncChoice = MachineTarget['kind']

export type MinecraftSyncTarget =
  | { kind: 'off' }
  /** The edition is not installed, or no folder is chosen. */
  | { kind: 'missing'; label: string }
  | { kind: 'ready'; label: string; comMojang: string }

const EDITION_LABEL = { stable: 'Minecraft', preview: 'Minecraft Preview' } as const
const SETTING = { stable: 'minecraft', preview: 'minecraftPreview' } as const
const TARGET_LABEL: Record<string, string> = {
  minecraft: 'Minecraft',
  minecraftPreview: 'Minecraft Preview',
  server: 'the Dedicated Server',
  project: 'the project folder'
}

/** Native builds use SALP_COM_MOJANG_PATH ahead of the saved preference. */
export function minecraftInstall(
  edition: MinecraftEdition,
  installs: readonly MinecraftInstall[] | null
) {
  return (
    installs?.find(install => install.edition === edition && install.launcher === 'environment') ??
    installs?.find(install => install.edition === edition)
  )
}

/** The folder of an install, after the launcher profile it belongs to. */
export function installPlace(install: MinecraftInstall | undefined) {
  if (!install) return 'Not found on this computer'
  const { launcher, profile, comMojang } = install
  return launcher === 'blockintosh' ? `Blockintosh profile “${profile}”: ${comMojang}` : comMojang
}

/** Where builds for `edition` go on this computer. */
export function minecraftSyncTarget(
  edition: MinecraftEdition,
  setting: MachineTarget | undefined,
  installs: readonly MinecraftInstall[] | null
): MinecraftSyncTarget {
  const label = EDITION_LABEL[edition]
  const install = minecraftInstall(edition, installs)
  if (install?.launcher === 'environment')
    return {
      kind: 'ready',
      label: 'the folder set by SALP_COM_MOJANG_PATH',
      comMojang: install.comMojang
    }
  switch (setting?.kind) {
    case 'off':
      return { kind: 'off' }
    case 'folder': {
      const path = setting.path
      return path.trim()
        ? { kind: 'ready', label: 'your Minecraft folder', comMojang: path }
        : { kind: 'missing', label }
    }
    default: {
      return install
        ? { kind: 'ready', label, comMojang: install.comMojang }
        : { kind: 'missing', label }
    }
  }
}

/**
 * `pack@target` from an unmanaged-pack error, said for people. `fellBack`
 * says the named target wasn't found, so the build went to the project folder.
 */
export function replaceDescription(rule: string, fellBack = false): string {
  const split = rule.indexOf('@')
  const pack = split < 0 ? rule : rule.slice(0, split)
  const target = split < 0 ? 'project' : rule.slice(split + 1)
  const place = fellBack
    ? 'the project’s target/packs folder'
    : target.startsWith('project:')
      ? target.slice('project:'.length)
      : (TARGET_LABEL[target] ?? target)
  return `The ${pack} pack already in ${place} was not put there by Salp, so the build stopped before changing anything. Replace it with this project’s pack?`
}

const INSTALL_REFRESH_MS = 5_000

/**
 * Development builds publish straight into Minecraft through the build's
 * `minecraft` target. This chooses where that is on this computer, reports
 * where builds went, and offers to replace packs Salp didn't write.
 */
export function useMinecraftSync(options: {
  project: Accessor<OpenedProject | null>
  projectNow(): OpenedProject | null
  native: Accessor<boolean>
  toast: NotificationSink
  /** The open session's profile, kept when its targets are resolved again. */
  profile: Accessor<string>
  /** Whether that profile plays on Minecraft Preview, until a build says where it went. */
  preview?: Accessor<boolean>
  configureSession: (configuration: { profile: string; overwrite?: string[] }) => Promise<void>
  runBuild: () => void | Promise<void>
}) {
  const [installs, setInstalls] = createSignal<MinecraftInstall[] | null>(null)
  const [settings, setSettings] = createSignal<MachineSettings | null>(null)
  /** The edition this project's last build published to. */
  const [built, setBuilt] = createSignal<MinecraftEdition | null>(null)
  const edition = createMemo<MinecraftEdition>(
    () => built() ?? (options.preview?.() ? 'preview' : 'stable')
  )
  const available = createMemo(() => options.native())
  const setting = () => settings()?.[SETTING[edition()]]
  const target = createMemo(() => minecraftSyncTarget(edition(), setting(), installs()))
  const choice = createMemo<MinecraftSyncChoice>(() => setting()?.kind ?? 'auto')
  /** The editions builds may go to on this computer, by name. */
  const games = createMemo<readonly string[]>(() =>
    (['stable', 'preview'] as const)
      .filter(
        each => minecraftSyncTarget(each, settings()?.[SETTING[each]], installs()).kind === 'ready'
      )
      .map(each => EDITION_LABEL[each])
  )
  const native = () => import('@salplabs/ide-runtime/desktop')

  let loading: Promise<MinecraftInstall[]> | null = null
  let checkedAt = 0
  /** Minecraft creates `com.mojang` on its first launch, so a refresh looks again. */
  /** Bumped by every save, so a read that started before one can't undo it. */
  let saves = { stable: 0, preview: 0 }
  function loadInstalls(refresh = false): Promise<MinecraftInstall[]> {
    const found = untrack(installs)
    if (found && !refresh) return Promise.resolve(found)
    loading ??= native()
      .then(async runtime => {
        const started = saves
        const [result, stored] = await Promise.all([
          runtime.listMinecraftInstalls(),
          runtime.readMachineSettings()
        ])
        checkedAt = Date.now()
        setInstalls(() => result)
        if (started === saves) setSettings(() => stored)
        return result
      })
      .finally(() => {
        loading = null
      })
    return loading
  }
  createEffect(
    () => available(),
    needed => {
      if (!needed) return
      void loadInstalls().catch(() => undefined)
      // Coming back from launching Minecraft finds the folder it just created.
      const refresh = () => {
        if (Date.now() - checkedAt > INSTALL_REFRESH_MS)
          void loadInstalls(true).catch(() => undefined)
      }
      window.addEventListener('focus', refresh)
      return () => window.removeEventListener('focus', refresh)
    }
  )

  // Another project starts from its own profile's edition and says again what's missing.
  createEffect(
    options.project,
    () => {
      setBuilt(null)
      noticedMissing.clear()
      shownPrompt = null
      pendingRules.clear()
    },
    { defer: true }
  )

  /** Resolve the session's targets again and build, so packs land where chosen. */
  async function republish(project: OpenedProject | null) {
    if (!project || options.projectNow() !== project) return
    try {
      await options.configureSession({ profile: untrack(options.profile) })
      if (options.projectNow() === project) await options.runBuild()
    } catch (cause) {
      options.toast.add({
        title: 'Could not build there',
        description: hostErrorFromUnknown(cause).message,
        color: 'error'
      })
    }
  }

  // Settings and the Run menu both read and rewrite the same machine file.
  const machineWrites = new SerialQueue()

  /** Save where `forEdition`'s builds go on this computer, then build there. */
  async function choose(
    next: MinecraftSyncChoice,
    folder?: string,
    forEdition: MinecraftEdition = untrack(edition),
    project = options.projectNow()
  ) {
    if (next === 'folder' && !folder?.trim()) {
      // Choosing Custom Folder again keeps the folder; without one, ask for it.
      const stored = settings()?.[SETTING[forEdition]]
      if (stored?.kind !== 'folder' || !stored.path.trim()) return chooseFolder(forEdition, project)
      folder = stored.path
    }
    const value: MachineTarget =
      next === 'folder' ? { kind: 'folder', path: folder! } : { kind: next }
    let saved: { target: MachineTarget; revision: number }
    try {
      saved = await machineWrites.enqueue(async () => {
        // Read inside the queue because another edition or salp dev may have saved.
        const runtime = await native()
        const current = await runtime.readMachineSettings()
        const updated = await runtime.writeMachineSettings({
          ...current,
          [SETTING[forEdition]]: value
        })
        const revision = saves[forEdition] + 1
        saves = { ...saves, [forEdition]: revision }
        setSettings(() => updated)
        return { target: updated[SETTING[forEdition]], revision }
      })
    } catch (cause) {
      options.toast.add({
        title: 'Could not save where builds go',
        description: hostErrorFromUnknown(cause).message,
        color: 'error'
      })
      return
    }
    // A search already in flight may have enumerated the folders before this save.
    if (loading) await loading.catch(() => undefined)
    const found = await loadInstalls(true).catch(() => untrack(installs))
    // A later choice for this edition may have saved during install detection.
    if (saved.revision !== saves[forEdition]) return
    // Signals settle later; the toast must describe the setting just saved.
    const chosen = minecraftSyncTarget(forEdition, saved.target, found)
    if (chosen.kind === 'missing') noticeMissing(forEdition)
    if (chosen.kind === 'ready') {
      options.toast.add({
        title: `Development builds now go to ${chosen.label}`,
        description: 'Open a world with these packs, then run /reload after each build.',
        color: 'success'
      })
    }
    if (chosen.kind === 'off') {
      options.toast.add({
        title: `Builds no longer go to ${EDITION_LABEL[forEdition]} from this computer`,
        description: 'They go to the project’s target/packs folder instead.',
        color: 'info'
      })
    }
    await republish(project)
  }

  async function chooseFolder(
    forEdition: MinecraftEdition = untrack(edition),
    project = options.projectNow()
  ) {
    try {
      const folder = await (await native()).pickNativeMinecraftDirectory()
      await choose('folder', folder, forEdition, project)
    } catch (cause) {
      if (isCancellation(cause)) return
      options.toast.add({
        title: 'Could not choose the Minecraft folder',
        description: hostErrorFromUnknown(cause).message,
        color: 'error'
      })
    }
  }

  const noticedMissing = new Set<MinecraftEdition>()
  /** The Replace prompt on screen, so watch builds don't stack copies of it. */
  let shownPrompt: { rule: string } | null = null
  // One publication can stop at several foreign packs in succession.
  const pendingRules = new Map<string, string>()
  function overwriteTarget(rule: string) {
    const destination = rule.slice(rule.indexOf('@') + 1)
    const named =
      destination === 'minecraft' ? 'stable' : destination === 'minecraftPreview' ? 'preview' : null
    if (!named) return { where: destination, fellBack: false }
    const target = minecraftSyncTarget(
      named,
      untrack(settings)?.[SETTING[named]],
      untrack(installs)
    )
    return { where: JSON.stringify(target), fellBack: target.kind !== 'ready' }
  }
  let pendingProfile: string | undefined
  function noticeMissing(forEdition: MinecraftEdition, root?: string) {
    if (noticedMissing.has(forEdition)) return
    noticedMissing.add(forEdition)
    const label = EDITION_LABEL[forEdition]
    options.toast.add({
      title: `Salp could not find ${label}`,
      description: root
        ? `This build went to ${root} instead. Choose the com.mojang folder to build into.`
        : 'Choose its com.mojang folder to build into.',
      color: 'warning',
      actions: [{ label: 'Choose Folder…', onClick: () => void chooseFolder(forEdition) }]
    })
  }

  return {
    available,
    installs,
    settings,
    edition,
    target,
    choice,
    games,
    loadInstalls,
    choose,
    chooseFolder,
    /** Builds into the Minecraft Salp found, or asks for a folder. */
    async enable() {
      const project = options.projectNow()
      const forEdition = untrack(edition)
      const found = await loadInstalls(true).catch(() => [] as MinecraftInstall[])
      return minecraftInstall(forEdition, found)
        ? choose('auto', undefined, forEdition, project)
        : chooseFolder(forEdition, project)
    },
    disable: () => choose('off'),
    /** After a successful build: follow the edition it used, and say once when it fell back. */
    afterBuild(stats: BuildStats) {
      shownPrompt = null
      pendingRules.clear()
      // Builds outside the desktop app never reach Minecraft, so there is nothing to say.
      if (!untrack(available)) return
      const named = (stats.published ?? []).filter(
        destination => destination.id === 'minecraft' || destination.id === 'minecraftPreview'
      )
      const first = named[0]
      if (first) setBuilt(first.id === 'minecraftPreview' ? 'preview' : 'stable')
      for (const destination of named) {
        const targetEdition = destination.id === 'minecraftPreview' ? 'preview' : 'stable'
        if (destination.fallback) {
          if (untrack(settings)?.[SETTING[targetEdition]]?.kind !== 'off')
            noticeMissing(targetEdition, destination.root)
        } else noticedMissing.delete(targetEdition)
      }
    },
    /** After a build stopped at a pack Salp didn't write. */
    afterUnmanagedPack(rule: string) {
      const profile = untrack(options.profile)
      if (profile !== pendingProfile) {
        shownPrompt = null
        pendingRules.clear()
      }
      if (shownPrompt?.rule === rule) return
      const prompt = { rule }
      shownPrompt = prompt
      pendingProfile = profile
      const project = options.projectNow()
      const approvals = new Map(pendingRules)
      for (const [item, where] of approvals) {
        // `project` names no folder any more once there are several.
        const outdated = item.endsWith('@project') && rule.includes('@project:')
        if (outdated || overwriteTarget(item).where !== where) approvals.delete(item)
      }
      approvals.set(rule, overwriteTarget(rule).where)
      const rules = [...approvals.keys()]
      const current = () =>
        project !== null &&
        options.projectNow() === project &&
        untrack(options.profile) === profile &&
        rules.every(item => overwriteTarget(item).where === approvals.get(item))
      options.toast.add({
        title: 'A pack is in the way',
        description: rules
          .map(item => replaceDescription(item, overwriteTarget(item).fellBack))
          .join(' '),
        color: 'warning',
        actions: [
          {
            label: 'Replace It',
            onClick: () => {
              if (shownPrompt !== prompt) return
              shownPrompt = null
              if (!current()) {
                options.toast.add({
                  title: 'Nothing was replaced',
                  description:
                    'The project or where builds go changed since. Build again to see what is in the way now.',
                  color: 'info'
                })
                return
              }
              pendingRules.clear()
              for (const [item, where] of approvals) pendingRules.set(item, where)
              void options
                .configureSession({ profile, overwrite: rules })
                .then(() => {
                  if (current()) return options.runBuild()
                })
                .catch(cause => {
                  if (!current()) return
                  pendingRules.clear()
                  options.toast.add({
                    title: 'Could not replace the pack',
                    description: hostErrorFromUnknown(cause).message,
                    color: 'error'
                  })
                })
            }
          }
        ]
      })
    }
  }
}

export type MinecraftSyncController = ReturnType<typeof useMinecraftSync>
