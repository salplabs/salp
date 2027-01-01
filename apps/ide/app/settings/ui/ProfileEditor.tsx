import { createEffect, createSignal, For, Show } from 'solid-js'
import type { MinecraftEdition, ProfileSummary } from '@salplabs/protocol'
import {
  Button,
  ChoiceCards,
  IconButton,
  Input,
  SegmentedControl,
  Select,
  SettingRow,
  SidebarNotice,
  Switch
} from '@salplabs/ui'
import { profileLabel } from '~/builds/buildProfiles'
import { packLabel } from '~/project/packLabels'
import {
  builtInProfileNames,
  channelValue,
  exportFormatDraft,
  exportsFromSummary,
  descendantsOf,
  inheritedProfile,
  inheritedTargets,
  inheritedExport,
  effectiveExport,
  PACK_PLACEHOLDERS,
  renameDraft,
  type NamedTarget,
  type ProfileDraft,
  type ProfileExportDraft,
  type TargetDraft
} from '~/builds/profileEdits'
import { NameTemplateInput } from './NameTemplateInput'
import { ExportCard } from './ExportCard'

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
const EDITIONS: { value: MinecraftEdition; label: string }[] = [
  { value: 'stable', label: 'Stable' },
  { value: 'preview', label: 'Preview' }
]

/** How long typing pauses before names are worked out again. */
const PREVIEW_DELAY_MS = 150

/** A field the profile may leave to what it extends; reset removes it from the entry. */
const inheritable = (label: string, set: boolean, reset: () => void) => ({
  modified: set,
  onReset: reset,
  resetTooltip: 'Inherit',
  resetLabel: `Inherit ${label.toLowerCase()}`
})

export function ProfileEditor(props: {
  editing: { draft: ProfileDraft; previous: string | null }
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
    draft().extends ??
    (builtInProfileNames.has(draft().name.trim()) ? 'the built-in profile' : null)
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
          builtInProfileNames.has(draft().name.trim())
            ? 'Settings this profile leaves unset come from here, else from the built-in profile.'
            : 'Settings this profile leaves unset come from here.'
        }
      >
        <Select
          ariaLabel="Profile to extend"
          class="w-full sm:w-56"
          value={draft().extends ?? ''}
          options={[
            {
              value: '',
              label: builtInProfileNames.has(draft().name.trim()) ? 'Built-in' : 'Nothing'
            },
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
