import type { Accessor } from '@solidjs/signals'
import type { ProfileSummary } from '@salplabs/protocol'
import { findProfile } from '~/builds/buildProfiles'

export interface BuildProfileOptions {
  /** The profile Build uses: the menus list the project's profiles to pick from. */
  profile?: {
    current: Accessor<string>
    choose: (name: string) => void | Promise<void>
    /** Open Settings at the project's profiles. */
    edit: () => void
  }
  buildProfiles?: Accessor<readonly ProfileSummary[]>
}

/** The profile that Build uses. */
export const currentProfile = ({ profile, buildProfiles }: BuildProfileOptions): ProfileSummary =>
  findProfile(buildProfiles?.() ?? [], profile?.current() ?? 'dev')

/** Whether Build uses a profile with one of these targets. */
export const buildsTo = (options: BuildProfileOptions, ...names: string[]): boolean =>
  currentProfile(options).targets.some(target => names.includes(target))
