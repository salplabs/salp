import { type JSX } from '@solidjs/web'
import { createEffect, createSignal, For, Show } from 'solid-js'
import type { MinecraftEdition, ExportFormat, ProfileSummary } from '@salpland/protocol'
import {
  Button,
  Checkbox,
  ChoiceCards,
  ConfirmationDialog,
  Field,
  IconButton,
  Input,
  SegmentedControl,
  Select,
  SettingRow,
  SidebarNotice,
  Switch,
  ToolbarButton,
  type ConfirmationTicket
} from '@salpland/ui'
import {
  offeredProfiles,
  profileDescription,
  profileExports,
  profileLabel
} from '~/shared/buildProfiles'
import { packLabel } from '~/shared/packLabels'
import {
  archivePlaceholders,
  channelValue,
  draftFromSummary,
  exportFormatDraft,
  exportsFromSummary,
  descendantsOf,
  inheritedProfile,
  inheritedTargets,
  isWorldFormat,
  inheritedExport,
  newProfileDraft,
  PACK_PLACEHOLDERS,
  profileDraftProblem,
  profileRemovalProblem,
  renameDraft,
  type NamedTarget,
  type ProfileDraft,
  type ProfileExportDraft,
  type TargetDraft
} from '~/shared/profileEdits'
import type { SettingsCommands } from './contracts'
import { NameTemplateInput } from './NameTemplateInput'

const BUILT_IN = new Set(['dev', 'release', 'server', 'device', 'ci'])
const NAMED: { value: NamedTarget; label: string; description: string; icon: string }[] = [
  {
    value: 'minecraft',
    label: 'Minecraft',
    description: 'com.mojang on each computer',
    icon: 'i-lucide-monitor'
  },
  {
    value: 'minecraftPreview',
    label: 'Minecraft Preview',
    description: 'Preview’s com.mojang',
    icon: 'i-lucide-flask-conical'
  },
  {
    value: 'server',
    label: 'Dedicated Server',
    description: 'The project’s server',
    icon: 'i-lucide-server'
  },
  {
    value: 'device',
    label: 'Phone or tablet',
    description: 'target/device, with a QR code',
    icon: 'i-lucide-smartphone'
  }
]
const FORMATS: { value: ExportFormat; label: string; description: string }[] = [
  { value: 'mcaddon', label: '.mcaddon', description: 'Every selected pack in one file' },
  { value: 'mcpack', label: '.mcpack', description: 'One file per pack' },
  { value: 'mcworld', label: '.mcworld', description: 'A project world with its packs' },
  { value: 'mctemplate', label: '.mctemplate', description: 'A world template with its packs' }
]
const EDITIONS: { value: MinecraftEdition; label: string }[] = [
  { value: 'stable', label: 'Stable' },
  { value: 'preview', label: 'Preview' }
]

/** How long typing pauses before names are worked out again. */
const PREVIEW_DELAY_MS = 150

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

function effectiveExport(
  item: ProfileExportDraft,
  parent: ReturnType<typeof inheritedExport>
): ProfileExportDraft {
  if (!parent) return item
  return {
    format: item.format ?? parent.format ?? null,
    packs: item.packs ?? parent.packs ?? null,
    world: item.world ?? parent.world ?? null,
    fileName: item.fileName ?? parent.fileName ?? null,
    label: item.label ?? parent.label ?? null,
    channel: item.channel ?? parent.channel ?? null
  }
}

// Keep the original object editable if the user removes the extra exports.
// Only a list sent to preview or save needs the fields its first entry inherited.
function submittedDraft(draft: ProfileDraft, profiles: readonly ProfileSummary[]): ProfileDraft {
  if (!draft.exports || draft.exports.length < 2 || draft.exportList) return draft
  const [first, ...rest] = draft.exports
  return {
    ...draft,
    exports: [effectiveExport(first!, inheritedExport(draft, profiles, 0)), ...rest]
  }
}

/** The project's build profiles, with an editor that writes `salp.profiles` in `config.json`. */
export function ProfileSettings(props: {
  profiles: readonly ProfileSummary[]
  /** The open project's profile. */
  current?: string
  /** Whether Build downloads an export, which leaves out profiles for the desktop's targets. */
  downloads?: boolean
  /** The project's pack ids, for per-pack destinations and exports. */
  packs: readonly string[]
  commands: SettingsCommands['profiles']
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
          props.commands.preview(submittedDraft(draft, props.profiles), current().previous)
        }
        onCancel={() => edit(null)}
        onSave={() =>
          void run(current().previous, () =>
            props.commands.save(submittedDraft(current().draft, props.profiles), current().previous)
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
                    icon={BUILT_IN.has(profile.name) ? 'rotate-ccw' : 'trash-2'}
                    label={`${BUILT_IN.has(profile.name) ? 'Reset' : 'Remove'} profile ${profile.name}`}
                    size="sm"
                    variant="ghost"
                    disabled={busy()}
                    onClick={() => {
                      const problem = profileRemovalProblem(profile.name, props.profiles)
                      if (problem) return setError(`Can’t remove ${profile.name}: ${problem}`)
                      const builtIn = BUILT_IN.has(profile.name)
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
          if (confirmed) await run(String(name), () => props.commands.remove(String(name)))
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

/** A field the profile may leave to what it extends; reset removes it from the entry. */
const inheritable = (label: string, set: boolean, reset: () => void) => ({
  modified: set,
  onReset: reset,
  resetTooltip: 'Inherit',
  resetLabel: `Inherit ${label.toLowerCase()}`
})

function ProfileEditor(props: {
  editing: Editing
  profiles: readonly ProfileSummary[]
  packs: readonly string[]
  problem: string | null
  error: string | null
  busy: boolean
  onChange(draft: ProfileDraft): void
  /** The profile `draft` would make, with the names of its folders and archives. */
  preview(draft: ProfileDraft): Promise<ProfileSummary | null>
  onCancel(): void
  onSave(): void
}) {
  const draft = () => props.editing.draft
  const update = (patch: Partial<ProfileDraft>) => props.onChange({ ...draft(), ...patch })
  const inherited = () => inheritedProfile(draft(), props.profiles)
  const [preview, setPreview] = createSignal<ProfileSummary | null>(null)
  createEffect(draft, next => {
    let current = true
    const timer = setTimeout(async () => {
      const profile = await props.preview(next)
      if (current) setPreview(() => profile)
    }, PREVIEW_DELAY_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
  })
  // Extending a profile that extends this one would make a cycle.
  const parents = () => {
    const previous = props.editing.previous
    const descendants = previous ? descendantsOf(previous, props.profiles) : new Set<string>()
    return props.profiles
      .filter(
        profile =>
          profile.name !== draft().name.trim() &&
          profile.name !== previous &&
          !descendants.has(profile.name)
      )
      .map(profile => profile.name)
  }
  // Inherited destinations and exports show as they are; the first change
  // writes them into this profile, and Inherit removes them again.
  const targets = () => draft().targets ?? inheritedTargets(draft(), props.profiles)
  const setTargets = (next: TargetDraft[]) => update({ targets: next })
  const setTarget = (index: number, target: TargetDraft) =>
    setTargets(targets().map((entry, position) => (position === index ? target : entry)))
  const named = () => targets().flatMap(target => (target.kind === 'named' ? [target.name] : []))
  const chooseNamed = (chosen: readonly string[]) => {
    const kept = targets().filter(target => target.kind !== 'named' || chosen.includes(target.name))
    const added = NAMED.filter(
      option => chosen.includes(option.value) && !named().includes(option.value)
    ).map(option => ({ kind: 'named', name: option.value }) as TargetDraft)
    setTargets([...kept, ...added])
  }
  const folders = () =>
    targets()
      .map((target, index) => ({ target, index }))
      .filter(({ target }) => target.kind !== 'named')
  const exports = () => draft().exports ?? exportsFromSummary(inherited().exports)
  const updateExport = (index: number, patch: Partial<ProfileExportDraft>) =>
    update({
      exports: exports().map((item, position) =>
        position === index ? { ...item, ...patch } : item
      )
    })
  const merged = (index: number) => inheritedExport(draft(), props.profiles, index)
  const label = () =>
    profileLabel({
      name: draft().name.trim(),
      mode: draft().mode ?? inherited().mode,
      label: draft().label ?? inherited().label
    })
  const channel = () => channelValue(draft().channel) ?? inherited().channel
  /** Where unset settings come from, for the rows that show them. */
  const source = () =>
    draft().extends ?? (BUILT_IN.has(draft().name.trim()) ? 'the built-in profile' : null)
  return (
    <>
      <SettingRow label="Name" description="Pick it in the build bar or pass --profile to the CLI.">
        <Input
          ariaLabel="Profile name"
          value={draft().name}
          onValueChange={name =>
            props.onChange(renameDraft(draft(), name, props.editing.previous === null))
          }
          class="w-full sm:w-56"
        />
      </SettingRow>
      <SettingRow
        label="Extends"
        description={
          BUILT_IN.has(draft().name.trim())
            ? 'Settings this profile leaves unset come from here, else from the built-in profile.'
            : 'Settings this profile leaves unset come from here.'
        }
      >
        <Select
          ariaLabel="Profile to extend"
          class="w-full sm:w-56"
          value={draft().extends ?? ''}
          options={[
            { value: '', label: BUILT_IN.has(draft().name.trim()) ? 'Built-in' : 'Nothing' },
            ...parents().map(name => ({ value: name, label: name }))
          ]}
          onValueChange={value => update({ extends: value || null })}
        />
      </SettingRow>
      <SettingRow
        label="Compile mode"
        description="Debug keeps files readable and adds source maps. Production makes them small."
        {...inheritable('Compile mode', draft().mode !== null, () => update({ mode: null }))}
      >
        <SegmentedControl
          label="Compile mode"
          value={draft().mode ?? inherited().mode}
          options={[
            { value: 'debug', label: 'Debug' },
            { value: 'production', label: 'Production' }
          ]}
          onValueChange={mode => update({ mode })}
        />
      </SettingRow>
      <SettingRow
        label="Destinations"
        description={
          draft().targets === null && source()
            ? `Where builds go, from ${source()} until you change them.`
            : 'Where builds go. Without any, packs go to target/packs.'
        }
        layout="stacked"
        {...inheritable('Destinations', draft().targets !== null, () => update({ targets: null }))}
      >
        <div class="flex w-full flex-col gap-2">
          <ChoiceCards
            ariaLabel="Destinations"
            multiple
            compact
            columns={4}
            value={named()}
            options={NAMED}
            onValueChange={chooseNamed}
          />
          <For each={folders()} keyed={false}>
            {entry => (
              <FolderTarget
                target={entry().target}
                packs={props.packs}
                onChange={next => setTarget(entry().index, next)}
                onRemove={() =>
                  setTargets(targets().filter((_, position) => position !== entry().index))
                }
              />
            )}
          </For>
          <div class="flex flex-wrap gap-1">
            <Button
              size="sm"
              variant="ghost"
              icon="folder"
              onClick={() => setTargets([...targets(), { kind: 'folder', path: '' }])}
            >
              Add folder
            </Button>
            <Show when={!targets().some(target => target.kind === 'perPack')}>
              <Button
                size="sm"
                variant="ghost"
                icon="folder-tree"
                onClick={() => setTargets([...targets(), { kind: 'perPack', folders: {} }])}
              >
                Add a folder per pack
              </Button>
            </Show>
          </div>
        </div>
      </SettingRow>
      <SettingRow
        label="Pack folder name"
        description="What each pack's folder is called in destinations."
        layout="stacked"
        {...inheritable('Pack folder name', draft().packFolder !== null, () =>
          update({ packFolder: null })
        )}
      >
        <NameTemplateInput
          ariaLabel="Pack folder name"
          value={draft().packFolder ?? ''}
          placeholder={inherited().packFolder ?? 'Project name and source folder'}
          placeholders={PACK_PLACEHOLDERS}
          separator="_"
          names={(preview()?.packFolders ?? []).map(({ pack, folder }) => ({
            from: pack,
            name: folder
          }))}
          onValueChange={packFolder => update({ packFolder })}
        />
      </SettingRow>
      <SettingRow
        label="Strict"
        description="Fail builds on recoverable warnings."
        {...inheritable('Strict', draft().strict !== null, () => update({ strict: null }))}
      >
        <Switch
          ariaLabel="Strict"
          checked={draft().strict ?? inherited().strict}
          onCheckedChange={strict => update({ strict })}
        />
      </SettingRow>
      <SettingRow
        label="Export channel"
        description={
          channel()
            ? 'Packs get their own UUIDs and a higher version with every changed export, so they sit next to your release. Leave empty to keep those of your manifests.'
            : 'Packs keep the UUIDs and versions of your manifests. Name a channel, such as beta, for test builds that sit next to your release.'
        }
        {...inheritable('Export channel', draft().channel !== null, () =>
          update({ channel: null })
        )}
      >
        <Input
          ariaLabel="Export channel"
          value={(draft().channel ?? inherited().channel) || ''}
          placeholder="None"
          onValueChange={channel =>
            update({ channel: channel || (inherited().channel ? false : null) })
          }
          class="w-full sm:w-56"
        />
      </SettingRow>
      <SettingRow
        label="Pack label"
        description="On pack names and icons, such as “My Pack [dev]”. Leave empty for none."
        {...inheritable('Pack label', draft().label !== null, () => update({ label: null }))}
      >
        <Input
          ariaLabel="Pack label"
          value={draft().label ?? label()}
          placeholder="None"
          onValueChange={label => update({ label })}
          class="w-full sm:w-56"
        />
      </SettingRow>
      <SettingRow
        label="Exports"
        description={
          draft().exports === null && source()
            ? `What Export makes, from ${source()} until you change it. With several, Export All makes each.`
            : 'What Export makes with this profile. With several, Export All makes each.'
        }
        layout="stacked"
        {...inheritable('Exports', draft().exports !== null, () =>
          update({ exports: null, exportList: undefined })
        )}
      >
        <div class="flex w-full flex-col gap-2">
          <For each={exports()} keyed={false}>
            {(item, index) => (
              <ExportCard
                item={effectiveExport(item(), merged(index))}
                inheritsPacks={!!merged(index)?.packs}
                index={index}
                packs={props.packs}
                archives={preview()?.exports[index]?.archives ?? []}
                channel={(merged(index)?.channel ?? channel()) || ''}
                label={merged(index)?.label ?? label()}
                removable={exports().length > 1}
                onChange={patch => updateExport(index, patch)}
                onInheritLabel={
                  draft().exports && item().label !== null
                    ? () => updateExport(index, { label: null })
                    : undefined
                }
                onInheritChannel={
                  draft().exports && item().channel !== null
                    ? () => updateExport(index, { channel: null })
                    : undefined
                }
                onRemove={() =>
                  update({
                    exports: exports().filter((_, position) => position !== index),
                    exportList: index === 0 ? true : draft().exportList
                  })
                }
              />
            )}
          </For>
          <div>
            <Button
              size="sm"
              variant="ghost"
              icon="plus"
              onClick={() =>
                update({
                  exports: [...exports(), exportFormatDraft('mcpack')]
                })
              }
            >
              Add export
            </Button>
          </div>
        </div>
      </SettingRow>
      <SettingRow
        label="Dedicated Server edition"
        description="Which server this profile's Dedicated Server runs."
        {...inheritable('Dedicated Server edition', draft().serverEdition !== null, () =>
          update({ serverEdition: null })
        )}
      >
        <SegmentedControl
          label="Dedicated Server edition"
          value={draft().serverEdition ?? inherited().server.edition ?? 'stable'}
          options={EDITIONS}
          onValueChange={serverEdition => update({ serverEdition })}
        />
      </SettingRow>
      <SettingRow
        label="Dedicated Server version"
        description="An exact server version, such as 1.26.0.2."
        {...inheritable('Dedicated Server version', draft().serverVersion !== null, () =>
          update({ serverVersion: null })
        )}
      >
        <Input
          ariaLabel="Dedicated Server version"
          value={draft().serverVersion ?? ''}
          placeholder={inherited().server.version ?? 'Newest'}
          onValueChange={serverVersion => update({ serverVersion })}
          class="w-full sm:w-56"
        />
      </SettingRow>
      <Show when={props.error ?? props.problem}>
        {message => (
          <SidebarNotice tone={props.error ? 'danger' : 'warning'}>{message()}</SidebarNotice>
        )}
      </Show>
      <div class="flex justify-end gap-2 px-3 py-2">
        <Button size="sm" variant="ghost" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          tone="primary"
          loading={props.busy}
          disabled={!!props.problem}
          onClick={props.onSave}
        >
          Save to config.json
        </Button>
      </div>
    </>
  )
}

/** A folder destination, or one folder per pack. */
function FolderTarget(props: {
  target: TargetDraft
  packs: readonly string[]
  onChange(target: TargetDraft): void
  onRemove(): void
}) {
  const folder = () => (props.target.kind === 'folder' ? props.target : null)
  const perPack = () => (props.target.kind === 'perPack' ? props.target : null)
  return (
    <div class="flex items-start gap-1.5">
      <div class="min-w-0 flex-1">
        <Show when={folder()}>
          {folder => (
            <Input
              ariaLabel="Folder in the project"
              size="sm"
              placeholder="Folder in the project, such as dist"
              value={folder().path}
              onValueChange={path => props.onChange({ kind: 'folder', path })}
            />
          )}
        </Show>
        <Show when={perPack()}>
          {perPack => (
            <fieldset class="grid gap-1.5 rounded-md border border-[var(--salp-border)] p-2 sm:grid-cols-2">
              <legend class="px-1 text-xs text-[var(--salp-text-muted)]">
                A folder per pack; packs left empty aren’t published here
              </legend>
              <For each={props.packs}>
                {pack => (
                  <Input
                    label={packLabel(pack)}
                    size="sm"
                    placeholder="Not published here"
                    value={perPack().folders[pack] ?? ''}
                    onValueChange={folder =>
                      props.onChange({
                        kind: 'perPack',
                        folders: { ...perPack().folders, [pack]: folder }
                      })
                    }
                  />
                )}
              </For>
            </fieldset>
          )}
        </Show>
      </div>
      <IconButton
        icon="x"
        label={folder() ? 'Remove folder' : 'Remove the folders per pack'}
        size="sm"
        variant="ghost"
        onClick={() => props.onRemove()}
      />
    </div>
  )
}

/** One export, with every setting labelled where it's edited. */
function ExportCard(props: {
  item: ProfileExportDraft
  inheritsPacks: boolean
  index: number
  packs: readonly string[]
  /** The channel it has without its own; empty for none. */
  channel: string
  /** The label it has without its own; empty for none. */
  label: string
  /** What its files are called. */
  archives: readonly string[]
  removable: boolean
  onChange(patch: Partial<ProfileExportDraft>): void
  /** Goes back to the inherited channel; unset while the export doesn't choose one. */
  onInheritChannel?: () => void
  onInheritLabel?: () => void
  onRemove(): void
}): JSX.Element {
  const named = (field: string) => `Export ${props.index + 1} ${field}`
  const inheritButton = (field: string, reset?: () => void) =>
    reset && (
      <ToolbarButton
        icon="undo-2"
        size="xs"
        variant="ghost"
        tooltip="Inherit"
        label={`Inherit ${named(field).toLowerCase()}`}
        onClick={reset}
      />
    )
  const selected = (pack: string) => props.item.packs?.includes(pack) ?? true
  const togglePack = (pack: string, on: boolean) => {
    const next = props.packs.filter(id => (id === pack ? on : selected(id)))
    // Omitting packs would restore the subset on a parent export.
    props.onChange({
      packs: !props.inheritsPacks && next.length === props.packs.length ? null : next
    })
  }
  return (
    <div class="flex w-full flex-col gap-2.5 rounded-lg border border-[var(--salp-border)] p-3">
      <div class="grid gap-2 sm:grid-cols-3">
        <Field label="Format" size="sm">
          {attributes => (
            <Select
              id={attributes.id}
              ariaLabel={named('format')}
              size="sm"
              value={props.item.format ?? 'mcaddon'}
              options={FORMATS}
              onValueChange={format => {
                if (format) props.onChange({ format: format as ExportFormat })
              }}
            />
          )}
        </Field>
        <Input
          label="Export channel"
          ariaLabel={named('export channel')}
          size="sm"
          placeholder="None"
          value={(props.item.channel ?? props.channel) || ''}
          onValueChange={channel =>
            props.onChange({ channel: channel || (props.channel ? false : null) })
          }
          trailing={inheritButton('export channel', props.onInheritChannel)}
        />
        <Input
          label="Pack label"
          ariaLabel={named('pack label')}
          size="sm"
          placeholder={(props.item.label === null && props.label) || 'None'}
          value={props.item.label ?? ''}
          onValueChange={label => props.onChange({ label })}
          trailing={inheritButton('pack label', props.onInheritLabel)}
        />
      </div>
      <Show
        when={isWorldFormat(props.item.format)}
        fallback={
          <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span class="text-xs text-[var(--salp-text-muted)]">Packs</span>
            <For each={props.packs}>
              {pack => (
                <Checkbox
                  label={packLabel(pack)}
                  checked={selected(pack)}
                  onCheckedChange={on => togglePack(pack, on === true)}
                />
              )}
            </For>
          </div>
        }
      >
        <Input
          label="World folder"
          ariaLabel={named('world folder')}
          size="sm"
          placeholder="Such as worlds/lobby"
          value={props.item.world ?? ''}
          onValueChange={world => props.onChange({ world })}
        />
      </Show>
      <NameTemplateInput
        label="File name"
        ariaLabel={named('file name')}
        placeholder="Default name"
        value={props.item.fileName ?? ''}
        placeholders={archivePlaceholders(props.item.format)}
        separator="-"
        names={props.archives.map(name => ({ name }))}
        onValueChange={fileName => props.onChange({ fileName })}
      />
      <Show when={props.removable}>
        <div class="flex justify-end">
          <Button
            size="sm"
            variant="ghost"
            tone="danger"
            icon="trash-2"
            aria-label={`Remove export ${props.index + 1}`}
            onClick={() => props.onRemove()}
          >
            Remove export
          </Button>
        </div>
      </Show>
    </div>
  )
}
