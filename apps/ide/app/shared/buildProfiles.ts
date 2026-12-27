import type { BuildMode, ExportFormat, MinecraftEdition, ProfileSummary } from '@salpland/protocol'

export type { ProfileSummary }

/** The profiles every project has, until its `config.json` has been read. */
export const BUILT_IN_PROFILES: readonly ProfileSummary[] = [
  {
    name: 'dev',
    mode: 'debug',
    targets: ['minecraft'],
    preview: false,
    configured: false,
    channel: 'dev',
    label: 'dev',
    exports: [{ format: 'mcaddon' }],
    server: {},
    strict: false
  },
  {
    name: 'release',
    mode: 'production',
    targets: ['target/release'],
    preview: false,
    configured: false,
    exports: [{ format: 'mcaddon' }],
    server: {},
    strict: false
  },
  {
    name: 'server',
    mode: 'debug',
    targets: ['server'],
    preview: false,
    configured: false,
    channel: 'dev',
    label: 'dev',
    exports: [{ format: 'mcaddon' }],
    server: {},
    strict: false
  },
  {
    name: 'device',
    mode: 'debug',
    targets: ['device'],
    preview: false,
    configured: false,
    channel: 'dev',
    label: 'dev',
    exports: [{ format: 'mcaddon' }],
    server: {},
    strict: false
  }
]

export const DEFAULT_PROFILE = 'dev'

const PROFILE_ICON: Record<string, string> = {
  dev: 'monitor',
  server: 'server',
  device: 'smartphone',
  release: 'package-check'
}

/** A profile's icon, by where the built-in ones test; others share one. */
export function profileIcon(name: string): string {
  return Object.hasOwn(PROFILE_ICON, name) ? PROFILE_ICON[name]! : 'layers'
}

/** `name`'s summary, or a built-in one for a profile `config.json` no longer defines. */
export function findProfile(profiles: readonly ProfileSummary[], name: string): ProfileSummary {
  return (
    profiles.find(profile => profile.name === name) ??
    BUILT_IN_PROFILES.find(profile => profile.name === name) ??
    BUILT_IN_PROFILES[0]!
  )
}

/** Built-in profiles that only differ from `dev` in a place browsers can't build to. */
const DESKTOP_PROFILES = new Set(['server', 'device'])

/**
 * The profiles to choose from, without those that repeat another: one that
 * follows its parent unchanged, as `ci` does `release`, and where Build
 * downloads an export (`downloads`) the ones for the server and devices, which
 * would each repeat `dev`. The project configuring one brings it back, as does
 * `current` using it.
 */
export function offeredProfiles(
  profiles: readonly ProfileSummary[],
  downloads: boolean,
  current: string
): readonly ProfileSummary[] {
  return profiles.filter(
    profile =>
      profile.configured ||
      profile.name === current ||
      !(profile.extends || (downloads && DESKTOP_PROFILES.has(profile.name)))
  )
}

const TARGET_LABEL: Record<string, string> = {
  minecraft: 'Minecraft',
  minecraftPreview: 'Minecraft Preview',
  server: 'Dedicated Server',
  device: 'Phone or tablet'
}

/** What pack labels may be, as the service's `label_fits` checks. */
export const LABEL = /^[^[\]#=\p{Cc}]{1,31}$/u

/** The profile development exports use: the one the session builds with, if it's for debugging. */
export function developmentProfile(mode: BuildMode, profile: string): string {
  return mode === 'debug' ? profile : DEFAULT_PROFILE
}

/** The export of `profile` that a request for `format` takes its settings from, as the service picks it. */
export function exportOf(profile: ProfileSummary, format: ExportFormat | undefined) {
  return profile.exports.find(item => (item.format ?? 'mcaddon') === format) ?? profile.exports[0]
}

/**
 * The channel a single export of `profile` publishes on in each format. Null
 * when it keeps the UUIDs and versions of the manifests.
 */
export function exportChannels(profile: ProfileSummary): Record<ExportFormat, string | null> {
  const channel = (format: ExportFormat) =>
    (exportOf(profile, format)?.channel ?? profile.channel) || null
  return {
    mcaddon: channel('mcaddon'),
    mcpack: channel('mcpack'),
    mcworld: channel('mcworld'),
    mctemplate: channel('mctemplate')
  }
}

/**
 * The label on a profile's packs, as the service resolves it: its own, else
 * a development profile's name if it can be one. Empty for none.
 */
export function profileLabel(profile: Pick<ProfileSummary, 'name' | 'mode' | 'label'>): string {
  const named = profile.mode === 'debug' && LABEL.test(profile.name) ? profile.name : ''
  return (profile.label ?? named).trim()
}

/** The archives `profile` exports, such as `.mcaddon, .mcworld`. */
export function profileExports(profile: ProfileSummary): string {
  return profile.exports.map(item => `.${item.format ?? 'mcaddon'}`).join(', ')
}

/**
 * One line for a picker: mode and where builds go, such as `Development to
 * Minecraft`, or what Build downloads: `Development .mcaddon`.
 */
export function profileDescription(profile: ProfileSummary, downloads = false): string {
  const mode = profile.mode === 'production' ? 'Production' : 'Debug'
  if (downloads) return `${mode} ${profileExports(profile) || '.mcaddon'}`
  const targets = profile.targets.map(target => TARGET_LABEL[target] ?? target)
  return `${mode} to ${targets.join(', ') || 'target/packs'}`
}

/** How a profile summary lists a target that maps packs to their own folders. */
export const PER_PACK_TARGETS = 'folders per pack'

/**
 * A profile's `targets` with the project's Dedicated Server added, as the
 * session takes them: none means `target/packs`, which stays. Null for a
 * per-pack target, which a list of targets can't carry.
 */
export function withServerTarget(targets: readonly string[]): string[] | null {
  if (targets.includes(PER_PACK_TARGETS)) return null
  const base = targets.length ? [...targets] : ['target/packs']
  return base.includes('server') ? base : [...base, 'server']
}

/**
 * The server build `profile` pins, as the Dedicated Server resolves it: its
 * `server` edition, else Preview for a profile that plays on Minecraft Preview,
 * else Stable for a version alone. Null when it pins nothing.
 */
export function serverPin(
  profile: ProfileSummary
): { edition?: MinecraftEdition; version?: string } | null {
  const { edition, version } = profile.server
  const resolved = edition ?? (profile.preview ? 'preview' : version ? 'stable' : undefined)
  if (!resolved && !version) return null
  return { ...(resolved ? { edition: resolved } : {}), ...(version ? { version } : {}) }
}
