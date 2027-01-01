import { type Accessor, createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { SalpBuildMode, SessionConfiguration } from '@salplabs/ide-runtime/browser/hub'
import {
  DEFAULT_PROFILE,
  findProfile,
  withServerTarget,
  type ProfileSummary
} from '~/shared/buildProfiles'

type SessionProfileOptions = {
  /** The open project; a new object when its session is replaced. */
  project: Accessor<{ id: string; session: unknown } | null>
  /** The profile and mode the open session was last switched to. */
  current: () => { buildProfile?: string; buildMode?: SalpBuildMode } | null
  profiles: Accessor<readonly ProfileSummary[]>
  /**
   * Whether `profiles` are the open project's own, from its `config.json`
   * (`loaded`), or still the built-ins because that file is invalid (`invalid`).
   */
  profilesState: Accessor<'loading' | 'loaded' | 'invalid'>
  /** Whether the project's Dedicated Server runs, so builds also publish to it. */
  serverInUse: Accessor<boolean>
  defaultProfile: Accessor<string>
  stored: {
    read(projectId: string): string | null
    write(projectId: string, profile: string): void
  }
  /** Switch the session to another profile or mode; see `configuration`. */
  setProfile(profile: string, mode: SalpBuildMode): Promise<void>
  /** Change the session's targets in place. */
  configure(configuration: SessionConfiguration): Promise<void>
  /** Build once, so a server that just started gets the project's packs. */
  runBuild(): Promise<void>
  /** Changing the session's targets failed. */
  onConfigureError(cause: unknown, server: boolean): void
}

type Wanted = {
  project: { id: string; session: unknown }
  name: string
  /** The profile requested before resolving a missing name. */
  requested: string
  mode: SalpBuildMode
  /** The profile's targets plus `server` while the server is in use; null for the profile's own. */
  targets: string[] | null
  /** Whether `name` replaces a chosen profile `config.json` doesn't define. */
  fallback: boolean
  /** Whether `name` was chosen, or falls back, and is remembered for the project. */
  remember: boolean
  /** The pick this applies, if any. */
  pick: Pick | null
}

/** A profile chosen in this window. */
type Pick = {
  name: string
  /** The profiles known when it was chosen; a name they lack waits for the next ones. */
  among: readonly ProfileSummary[]
  /** What the project built with before, which applies while the pick waits. */
  before: string
  /** The saved profile when chosen, until this pick resolves. */
  storedAtChoice: string | null | undefined
  /** Settles once the pick is applied, replaced or dropped. */
  settled: Promise<void>
  settle(done: Promise<void>): void
}

function createPick(
  name: string,
  among: readonly ProfileSummary[],
  before: string,
  storedAtChoice: string | null
): Pick {
  let settle!: (done: Promise<void>) => void
  const settled = new Promise<void>((resolve, reject) => {
    settle = done => done.then(resolve, reject)
  })
  // Whoever chose it hears of a failure; nobody else has to.
  settled.catch(() => {})
  return { name, among, before, storedAtChoice, settled, settle }
}

/**
 * The one owner of what the open session builds with: the project's chosen
 * profile (remembered per project, else the default), its mode from
 * `config.json`, and the project's server as an extra target while it runs.
 * Every change is applied through {@link apply}, so the session is configured
 * once per change and never with a stale profile or without the server.
 */
export function useSessionProfile(options: SessionProfileOptions) {
  // Profiles chosen in this window, by project; others come from storage.
  const [picks, setPicks] = createSignal<ReadonlyMap<string, Pick>>(new Map())

  /** What `project` should build with when `picked`; null until that can be told. */
  function resolve(
    project: { id: string; session: unknown },
    picked: string,
    from: { pick?: Pick; stored?: boolean } = {}
  ): Wanted | null {
    const profiles = options.profiles()
    const known = profiles.some(profile => profile.name === picked)
    const state = options.profilesState()
    // A custom profile's mode is known once config.json is read, and one just
    // chosen, such as a renamed profile, once it is read again.
    if (!known && (state === 'loading' || (state === 'loaded' && profiles === from.pick?.among)))
      return null
    const name = known ? picked : DEFAULT_PROFILE
    const profile = findProfile(profiles, name)
    const targets = options.serverInUse() ? withServerTarget(profile.targets) : null
    // One config.json no longer defines falls back to the default. While the
    // file is invalid the default only stands in, and the choice stays.
    const provisional = !known && state === 'invalid'
    const fallback = !known && !provisional
    return {
      project,
      name,
      requested: picked,
      mode: profile.mode,
      targets,
      fallback,
      // The default preference applies until a profile is chosen.
      remember: !provisional && (from.pick !== undefined || (fallback && from.stored === true)),
      pick: provisional ? null : (from.pick ?? null)
    }
  }

  /** What `project` builds with without a pick: its remembered profile, else the default. */
  function unpicked(project: { id: string; session: unknown }, name?: string): Wanted | null {
    if (name !== undefined) return resolve(project, name)
    const stored = untrack(() => options.stored.read(project.id))
    return resolve(project, stored ?? options.defaultProfile(), { stored: stored !== null })
  }

  const wanted = createMemo(() => {
    const project = options.project()
    if (!project) return null
    const pick = picks().get(project.id)
    if (!pick) return unpicked(project)
    // While a pick waits for config.json, the profile before it still gets
    // server and target changes.
    return resolve(project, pick.name, { pick }) ?? unpicked(project, pick.before)
  })

  let applied: {
    session: unknown
    /** Empty after a failed change, so the next one is tried again. */
    key: string
    choice: string
    targets: boolean
    /** The switch or reconfiguration alone, which the next change waits for. */
    configured: Promise<void>
    done: Promise<void>
  } | null = null

  /** Bring the session to `want`; repeated calls for the same state share one request. */
  function apply(want: Wanted): Promise<void> {
    const { project } = want
    const key = [want.name, want.mode, want.targets?.join('\n') ?? ''].join('\0')
    const last = applied
    const sameSession = last !== null && last.session === project.session
    // A provisional fallback can become permanent without changing the session.
    // Limit automatic fallback to the choice this session was already using.
    // Another window may have saved a profile our config.json does not yet list.
    const { pick } = want
    if (want.remember && pick) {
      const expected =
        pick.storedAtChoice === undefined && want.fallback ? pick.name : pick.storedAtChoice
      if (options.stored.read(project.id) === expected) options.stored.write(project.id, want.name)
      pick.storedAtChoice = undefined
    } else if (want.remember && (!sameSession || last.choice === want.requested)) {
      options.stored.write(project.id, want.name)
    }
    const provisional = !want.fallback && want.name !== want.requested
    const choice = provisional ? (sameSession ? last.choice : want.requested) : want.name
    if (sameSession && last.key === key) {
      last.choice = choice
      return last.done
    }
    const hadTargets = sameSession && last.targets
    // A server that just started, or a new session while it runs, needs a build.
    const reachesServer = want.targets !== null && !hadTargets
    // Changes apply in order, so each compares against what the last one switched to.
    const previous = last?.configured.catch(() => {})
    const configured = (async () => {
      await previous
      // The project was closed or replaced meanwhile; its successor applies its own.
      if (untrack(options.project)?.session !== project.session) return
      const current = options.current()
      const switching = current?.buildProfile !== want.name || current?.buildMode !== want.mode
      if (switching) await options.setProfile(want.name, want.mode)
      else if (want.targets || sameSession) {
        try {
          await options.configure(sessionConfiguration(want.name))
        } catch (cause) {
          options.onConfigureError(cause, want.targets !== null)
          throw cause
        }
      }
    })()
    const done = configured.then(() => (reachesServer ? options.runBuild() : undefined))
    const record = {
      session: project.session,
      key,
      choice,
      targets: want.targets !== null,
      configured,
      done
    }
    applied = record
    // A failed change is tried again on the next one, still as this session's.
    done.catch(() => {
      if (applied === record)
        applied = { ...record, key: '', targets: hadTargets, configured: Promise.resolve() }
    })
    return done
  }

  /** Apply `want` and settle its pick; a pick that fell back is forgotten. */
  function applyWanted(want: Wanted): Promise<void> {
    const done = apply(want)
    const { pick } = want
    if (pick) {
      pick.settle(done)
      if (want.fallback)
        setPicks(map => {
          if (map.get(want.project.id) !== pick) return map
          const next = new Map(map)
          next.delete(want.project.id)
          return next
        })
    }
    return done
  }

  createEffect(
    () => wanted(),
    want => {
      if (want) untrack(() => void applyWanted(want).catch(() => {}))
    }
  )

  /**
   * The session configuration for `profile`: its own targets, or with the
   * server added while it is in use. Profile switches apply this one.
   */
  function sessionConfiguration(profile: string): SessionConfiguration {
    return untrack(() => {
      const targets = options.serverInUse()
        ? withServerTarget(findProfile(options.profiles(), profile).targets)
        : null
      return targets ? { profile, targets } : { profile }
    })
  }

  return {
    /** Choose `profile` for the open project and apply it. */
    choose(profile: string): Promise<void> {
      const project = untrack(options.project)
      if (!project) return Promise.resolve()
      const replaced = untrack(picks).get(project.id)
      const before = untrack(wanted)?.name ?? untrack(options.current)?.buildProfile
      const pick = createPick(
        profile,
        untrack(options.profiles),
        before ?? DEFAULT_PROFILE,
        untrack(() => options.stored.read(project.id))
      )
      setPicks(map => new Map(map).set(project.id, pick))
      replaced?.settle(Promise.resolve())
      // Applied now when its mode is known, else once config.json is read
      // again; the effect then finds it done.
      const want = untrack(() => resolve(project, profile, { pick }))
      if (want) applyWanted(want).catch(() => {})
      return pick.settled
    },
    configuration: sessionConfiguration,
    /** `configuration` with the profile's targets, and the server, unless it names its own. */
    withServer(configuration: SessionConfiguration): SessionConfiguration {
      if (configuration.targets) return configuration
      const profile =
        configuration.profile ?? untrack(options.current)?.buildProfile ?? DEFAULT_PROFILE
      return { ...configuration, ...sessionConfiguration(profile) }
    }
  }
}
