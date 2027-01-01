import { Cell } from '~/shared/cell'
import { untrack, type Accessor } from '@solidjs/signals'
import { updatePreference } from '~/settings/idePreferences'

/** The built-in profile for each way to test; its targets decide where builds go. */
export type BuildMethod = 'dev' | 'server' | 'device'

export const BUILD_METHODS: readonly {
  value: BuildMethod
  label: string
  description: string
  icon: string
}[] = [
  {
    value: 'dev',
    label: 'Minecraft on this computer',
    description: 'Puts your add-on straight into the game.',
    icon: 'i-lucide-monitor'
  },
  {
    value: 'server',
    label: 'Dedicated Server',
    description: 'Runs a server on this computer that you join from Minecraft.',
    icon: 'i-lucide-server'
  },
  {
    value: 'device',
    label: 'Phone or tablet',
    description: 'Scan a QR code to get your add-on. The download updates with every build.',
    icon: 'i-lucide-smartphone'
  }
]

/**
 * What Build does to test packs. The profile decides where builds go; this
 * starts what its targets need: the server for `server`, the device page for
 * `device`. The first build in the desktop app asks which profile to test
 * with; the answer becomes the project's profile and the default for others.
 *
 * A browser can't reach Minecraft's folders, so there Build downloads what the
 * profile exports, and nothing builds until it's asked to.
 */
export function useBuildMethod(options: {
  /** Whether the next build asks first. */
  asking: Accessor<boolean>
  /** The open project's profile. */
  profile: Accessor<string>
  /** Where `profile` sends builds. */
  targets: (profile: string) => readonly string[]
  /** Make `profile` the open project's, and the default for projects without one. */
  chooseProfile: (profile: string) => Promise<void>
  /** Whether the desktop's methods are available; without them, Build downloads an export. */
  native: Accessor<boolean>
  /** Build what changed, or everything from scratch when `full`. */
  build: (full: boolean) => Promise<void>
  /** Identifies the open project, so what follows a build never uses another one. */
  sessionNow: () => object | undefined
  /** The last build's outcome. */
  phase: () => string
  /** Minecraft on this computer, which builds reload once its worlds connect to Salp. */
  minecraft: {
    /** Find out whether they do, before the chooser offers it. */
    check: () => void
    /** Make them; never holds up the build. */
    connect: () => void
  }
  /** Where builds end when `native` is off. */
  web: {
    /** Download what `profile` exports. */
    download: (profile: string) => Promise<unknown>
  }
  server: { running: () => boolean; start: () => Promise<unknown> }
  device: { running: () => boolean; show: () => Promise<void> }
}) {
  type Request = { session: object; full: boolean }
  const prompt = new Cell<Request | null>(null)
  let downloading: Request | undefined

  /** Tells whether the project and profile it was asked for are still in use. */
  function stillWanted(): () => boolean {
    const session = options.sessionNow()
    const profile = untrack(options.profile)
    return () => options.sessionNow() === session && untrack(options.profile) === profile
  }

  /** Build, and tell whether what the build was for may still follow. */
  async function finished(full: boolean): Promise<boolean> {
    const wanted = stillWanted()
    await options.build(full)
    const phase = options.phase()
    // A save while building drops the result, but what follows takes the save in.
    return phase !== 'error' && phase !== 'cancelled' && wanted()
  }

  async function run(profile: string, full: boolean) {
    const targets = options.targets(profile)
    const wanted = stillWanted()
    const startsServer = targets.includes('server') && !options.server.running()
    const showsDevice = targets.includes('device') && !options.device.running()
    if (startsServer) {
      // Starting builds into the server, but only what changed.
      if (full && !(await finished(true))) return
      await options.server.start()
    }
    // Build first, so the device page's first export is this build.
    if (!startsServer) await options.build(full)
    // The page shares the project that is open now, which may be another one.
    if (showsDevice && wanted()) await options.device.show()
  }

  /** Build first, so errors show where every build's do, then download the export. */
  async function download(full: boolean) {
    const session = options.sessionNow()
    if (!session) return
    // Asking again while it runs would download the same file twice.
    if (downloading?.session === session && (downloading.full || !full)) return
    const request = { session, full }
    downloading = request
    const profile = untrack(options.profile)
    try {
      // A rebuild asked for meanwhile downloads its own result.
      if (!(await finished(full)) || downloading !== request) return
      await options.web.download(profile)
    } finally {
      if (downloading === request) downloading = undefined
    }
  }

  return {
    choosing: () => prompt.value !== null,
    /** Whether Build downloads an export, which leaves watch builds nothing to update. */
    exports: () => !options.native(),
    /** Build where the profile says, asking first if the user hasn't chosen. */
    async build(full = false) {
      if (!untrack(options.native)) return download(full)
      if (untrack(options.asking)) {
        const session = options.sessionNow()
        if (!session) return
        options.minecraft.check()
        prompt.set({ session, full })
        return
      }
      await run(untrack(options.profile), full)
    },
    /** Test with `method`'s profile from now on, and build with it when the chooser asked. */
    async choose(method: BuildMethod, connectMinecraft = false) {
      const request = prompt.now
      const session = options.sessionNow()
      if (request && request.session !== session) {
        prompt.set(null)
        return
      }
      await options.chooseProfile(method)
      if (request !== prompt.now) return
      prompt.set(null)
      if (session !== options.sessionNow()) return
      // Only a profile that took counts as an answer; otherwise Build asks again.
      updatePreference('askBuildProfile', false)
      if (!request) return
      if (connectMinecraft && method === 'dev') options.minecraft.connect()
      await run(method, request.full)
    },
    cancel: () => prompt.set(null)
  }
}
