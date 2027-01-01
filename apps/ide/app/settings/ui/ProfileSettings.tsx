import { createSignal, For, Show } from 'solid-js'
import type { ProfileSummary } from '@salplabs/protocol'
import {
  Button,
  ConfirmationDialog,
  IconButton,
  SettingRow,
  SidebarNotice,
  type ConfirmationTicket
} from '@salplabs/ui'
import { offeredProfiles, profileDescription, profileExports } from '~/builds/buildProfiles'
import {
  builtInProfileNames,
  draftFromSummary,
  submittedDraft,
  newProfileDraft,
  profileDraftProblem,
  profileRemovalProblem,
  type ProfileDraft
} from '~/builds/profileEdits'
import type { Settings } from '../settings'
import { ProfileEditor } from './ProfileEditor'

type Editing = {
  draft: ProfileDraft
  previous: string | null
  /** The draft as opened, to tell unsaved changes. */
  initial: string
}

const opened = (draft: ProfileDraft, previous: string | null): Editing => ({
  draft,
  previous,
  initial: JSON.stringify(draft)
})

/** The project's build profiles, with an editor that writes `salp.profiles` in `config.json`. */
export function ProfileSettings(props: {
  profiles: readonly ProfileSummary[]
  /** The open project's profile. */
  current?: string
  /** Whether Build downloads an export, which leaves out profiles for the desktop's targets. */
  downloads?: boolean
  /** The project's pack ids, for per-pack destinations and exports. */
  packs: readonly string[]
  edits: Settings['profileEdits']
  highlighted?: string | null
}) {
  const [editing, setEditing] = createSignal<Editing | null>(null)
  /** The profile a confirmation asks to remove or reset. */
  const [removing, setRemoving] = createSignal<ConfirmationTicket | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  /** Run `task`, then close the editor unless it holds a profile other than `name`. */
  async function run(name: string | null, task: () => Promise<string | null>) {
    setBusy(true)
    setError(null)
    const failure = await task()
    setBusy(false)
    if (failure) setError(failure)
    else {
      if (editing()?.previous === name) setEditing(null)
      setRemoving(null)
    }
  }
  const edit = (next: Editing | null) => {
    setError(null)
    setRemoving(null)
    setEditing(next)
  }
  /** Another profile opens only after unsaved changes to this one are dropped. */
  const [switching, setSwitching] = createSignal<Editing | null | undefined>(undefined)
  const changed = () => {
    const current = editing()
    return !!current && JSON.stringify(current.draft) !== current.initial
  }
  const open = (next: Editing | null) => {
    if (changed()) setSwitching(() => next)
    else edit(next)
  }
  const isOpen = (name: string | null) => editing()?.previous === name && editing() !== null

  /** The open editor, read live so every change reaches Save. */
  const editor = (current: () => Editing) => (
    <fieldset
      disabled={busy()}
      class="min-w-0 mx-3 mb-3 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-sunken,var(--salp-surface))] py-1"
    >
      <ProfileEditor
        editing={current()}
        profiles={props.profiles}
        packs={props.packs}
        problem={profileDraftProblem(current().draft, props.profiles, current().previous)}
        error={error()}
        busy={busy()}
        onChange={draft => {
          if (!busy()) setEditing({ ...current(), draft })
        }}
        preview={draft =>
          props.edits.preview(submittedDraft(draft, props.profiles), current().previous)
        }
        onCancel={() => edit(null)}
        onSave={() =>
          void run(current().previous, () =>
            props.edits.save(submittedDraft(current().draft, props.profiles), current().previous)
          )
        }
      />
    </fieldset>
  )

  return (
    <>
      <For each={offeredProfiles(props.profiles, props.downloads ?? false, props.current ?? '')}>
        {profile => (
          <>
            <SettingRow
              data-setting={`profile-${profile.name}`}
              label={profile.name}
              description={summary(profile, props.downloads)}
              highlighted={props.highlighted === `profile-${profile.name}`}
            >
              <div class="flex items-center gap-1">
                <Show when={profile.configured}>
                  <IconButton
                    icon={builtInProfileNames.has(profile.name) ? 'rotate-ccw' : 'trash-2'}
                    label={`${builtInProfileNames.has(profile.name) ? 'Reset' : 'Remove'} profile ${profile.name}`}
                    size="sm"
                    variant="ghost"
                    disabled={busy()}
                    onClick={() => {
                      const problem = profileRemovalProblem(profile.name, props.profiles)
                      if (problem) return setError(`Can’t remove ${profile.name}: ${problem}`)
                      const builtIn = builtInProfileNames.has(profile.name)
                      setError(null)
                      setRemoving({
                        id: profile.name,
                        title: builtIn
                          ? `Reset ${profile.name} to its built-in settings?`
                          : `Remove the ${profile.name} profile?`,
                        description: builtIn
                          ? 'Its settings are removed from config.json, so the built-in ones apply again.'
                          : 'It’s removed from config.json.',
                        confirmLabel: builtIn ? 'Reset' : 'Remove',
                        danger: true
                      })
                    }}
                  />
                </Show>
                <Button
                  size="sm"
                  variant={isOpen(profile.name) ? 'ghost' : 'outline'}
                  icon={isOpen(profile.name) ? 'chevron-up' : 'pencil'}
                  disabled={busy()}
                  aria-expanded={isOpen(profile.name) ? 'true' : 'false'}
                  aria-label={`${isOpen(profile.name) ? 'Close' : 'Edit'} profile ${profile.name}`}
                  onClick={() =>
                    open(
                      isOpen(profile.name) ? null : opened(draftFromSummary(profile), profile.name)
                    )
                  }
                >
                  {isOpen(profile.name) ? 'Close' : 'Edit'}
                </Button>
              </div>
            </SettingRow>
            <Show when={isOpen(profile.name) && editing()}>{current => editor(current)}</Show>
          </>
        )}
      </For>
      <Show when={!editing() && error()}>
        <SidebarNotice tone="danger">{error()}</SidebarNotice>
      </Show>
      <ConfirmationDialog
        ticket={removing()}
        pending={busy()}
        onResolve={async (name, confirmed) => {
          // A failure shows below the list, so the dialog closes either way.
          if (confirmed) await run(String(name), () => props.edits.remove(String(name)))
          setRemoving(null)
        }}
      />
      <ConfirmationDialog
        ticket={
          switching() === undefined
            ? null
            : {
                id: 'discard',
                title: `Discard changes to ${editing()?.previous ?? 'the new profile'}?`,
                description: 'They haven’t been saved to config.json.',
                confirmLabel: 'Discard',
                danger: true
              }
        }
        onResolve={(_, confirmed) => {
          const next = switching()
          setSwitching(undefined)
          if (confirmed && next !== undefined) edit(next)
        }}
      />
      <SettingRow
        data-setting="profile-new"
        label="New profile"
        description="Its own compile mode, destinations and exports, saved in config.json."
      >
        <Button
          size="sm"
          variant={isOpen(null) ? 'ghost' : 'outline'}
          icon={isOpen(null) ? 'chevron-up' : 'plus'}
          disabled={busy()}
          aria-expanded={isOpen(null) ? 'true' : 'false'}
          onClick={() => open(isOpen(null) ? null : opened(newProfileDraft(props.profiles), null))}
        >
          {isOpen(null) ? 'Close' : 'New'}
        </Button>
      </SettingRow>
      <Show when={isOpen(null) && editing()}>{current => editor(current)}</Show>
    </>
  )
}

function summary(profile: ProfileSummary, downloads = false): string {
  if (downloads) return profileDescription(profile, true)
  const exports = profileExports(profile)
  return exports
    ? `${profileDescription(profile)}, exports ${exports}`
    : profileDescription(profile)
}
