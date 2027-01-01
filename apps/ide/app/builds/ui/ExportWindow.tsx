import { createMemo, createEffect, createSignal, For, Show } from 'solid-js'
import { Checkbox, Input, SegmentedControl, Select, Window } from '@salplabs/ui'
import type { ExportFormat } from '@salplabs/ide-runtime/protocol'
import { CreationActions } from '~/workbench/creation/ui/CreationActions'
import type { TemplateExportTarget, WorldDiscoveryStatus } from '../templateExport'
import { packLabel } from '~/project/packLabels'

type ExportInput = {
  format: ExportFormat
  /** Selected pack ids for `.mcaddon` and `.mcpack`. Omit to use the profile selection. */
  packs?: string[]
  world?: TemplateExportTarget
  /** A channel other than the profile's. */
  channel?: string
  /** Export what the live session builds, on its profile's channel. */
  development: boolean
}
export type ExportDialog = {
  open: boolean
  readonly busy: boolean
  readonly error: string | null
  /** Pack ids from `config.json`, in order. */
  readonly packs: readonly string[]
  readonly worlds: readonly TemplateExportTarget[]
  readonly worldDiscovery: WorldDiscoveryStatus
  /**
   * The channel each source exports each format on unless another is entered;
   * null keeps the UUIDs and versions in the manifests.
   */
  readonly channels: Record<'release' | 'development', Record<ExportFormat, string | null>>
  run(input: ExportInput): Promise<unknown>
}

const FORMATS = [
  { value: 'mcaddon', label: '.mcaddon' },
  { value: 'mcpack', label: '.mcpack' },
  { value: 'mcworld', label: '.mcworld' },
  { value: 'mctemplate', label: '.mctemplate' }
] as const satisfies readonly { value: ExportFormat; label: string }[]

const SOURCES = [
  { value: 'release', label: 'Release' },
  { value: 'development', label: 'Development' }
] as const

const FORMAT_NOTES: Record<ExportFormat, string> = {
  mcaddon: 'The selected packs in one file. Opening it installs them all.',
  mcpack: 'One file per pack.',
  mcworld: 'A playable copy of the world with every pack applied.',
  mctemplate: 'A world template with every pack applied, for creating new worlds.'
}

/** Matches what `salp_export::validate_label` accepts. */
const CHANNEL = /^[a-z0-9._-]{1,31}$/

export function ExportWindow(props: { dialog: ExportDialog }) {
  const [format, setFormat] = createSignal<ExportFormat>('mcaddon')
  const [source, setSource] = createSignal<'release' | 'development'>('release')
  /** Packs left out, so packs that load or appear while open start selected. */
  const [excluded, setExcluded] = createSignal<readonly string[]>([])
  const packs = () => props.dialog.packs.filter(id => !excluded().includes(id))
  const [world, setWorld] = createSignal('')
  const [channel, setChannel] = createSignal('')
  createEffect(
    createMemo(() => props.dialog.open),
    open => {
      if (!open) return
      setExcluded([])
      setWorld(props.dialog.worlds[0]?.path ?? '')
    }
  )
  const worldFormat = () => format() === 'mcworld' || format() === 'mctemplate'
  // Worlds found after opening offer the first one until another is chosen.
  const selectedWorld = () =>
    props.dialog.worlds.find(target => target.path === world()) ??
    (world() ? undefined : props.dialog.worlds[0])
  /** Where the archives get their UUIDs and versions. */
  const identity = () => {
    const name = channel().trim() || props.dialog.channels[source()][format()]
    return name ? `on the ${name} export channel` : 'with the UUIDs and versions in your manifests'
  }
  const error = () => {
    if (worldFormat()) {
      if (!selectedWorld())
        return props.dialog.worldDiscovery === 'searching'
          ? 'Looking for worlds…'
          : 'Choose a world to package.'
    } else if (packs().length === 0) return 'Select at least one pack.'
    const label = channel().trim()
    if (label && !CHANNEL.test(label))
      return 'An export channel is 1–31 lowercase letters, digits, dots, underscores or hyphens.'
    return null
  }
  const submit = () => {
    if (!props.dialog.open || props.dialog.busy || error()) return
    void props.dialog.run({
      format: format(),
      ...(worldFormat() ? { world: selectedWorld() } : { packs: packs() }),
      ...(channel().trim() ? { channel: channel().trim() } : {}),
      development: source() === 'development'
    })
  }
  const togglePack = (id: string, checked: boolean) =>
    setExcluded(current => (checked ? current.filter(pack => pack !== id) : [...current, id]))
  return (
    <Window
      open={props.dialog.open}
      busy={props.dialog.busy}
      title="Export"
      icon="package"
      description="Build the project and package it for Minecraft."
      onPrimary={submit}
      primaryDisabled={!!error()}
      onOpenChange={open => {
        if (!open) props.dialog.open = false
      }}
    >
      <form
        class="space-y-4"
        onSubmit={event => {
          event.preventDefault()
          submit()
        }}
      >
        <div class="space-y-1.5">
          <SegmentedControl
            label="Source"
            value={source()}
            options={SOURCES}
            onValueChange={setSource}
          />
          <p class="text-xs text-[var(--salp-text-muted)]">
            {source() === 'development'
              ? `The current development build, ${identity()}. Use it to test on a phone or another device.`
              : `A fresh release build of your saved files, ${identity()}.`}
          </p>
        </div>
        <div class="space-y-1.5">
          <SegmentedControl
            label="Format"
            value={format()}
            options={FORMATS}
            onValueChange={setFormat}
          />
          <p class="text-xs text-[var(--salp-text-muted)]">{FORMAT_NOTES[format()]}</p>
        </div>
        <Show
          when={worldFormat()}
          fallback={
            <fieldset class="space-y-2">
              <legend class="text-sm font-medium">Packs</legend>
              <div class="grid gap-2 sm:grid-cols-2">
                <For each={props.dialog.packs}>
                  {id => (
                    <Checkbox
                      label={packLabel(id)}
                      checked={packs().includes(id)}
                      onCheckedChange={value => togglePack(id, value === true)}
                    />
                  )}
                </For>
              </div>
              <p class="text-xs text-[var(--salp-text-muted)]">
                Packs that depend on each other export together.
              </p>
            </fieldset>
          }
        >
          <Select
            label="World"
            value={selectedWorld()?.path ?? world()}
            placeholder={
              props.dialog.worldDiscovery === 'searching'
                ? 'Looking for worlds…'
                : 'No worlds found'
            }
            options={props.dialog.worlds.map(target => ({
              value: target.path,
              label: target.name,
              description: target.location === 'project' ? 'Project world' : 'Minecraft world'
            }))}
            onValueChange={value => setWorld(value ?? '')}
          />
        </Show>
        <Input
          label="Export channel"
          value={channel()}
          placeholder={props.dialog.channels[source()][format()] ?? 'None'}
          onValueChange={setChannel}
          description="Exports on one channel update each other in Minecraft. Leave empty for the profile’s setting."
        />
        <CreationActions
          busy={props.dialog.busy}
          error={props.dialog.error || error()}
          disabled={!!error()}
          label="Export"
          onCancel={() => (props.dialog.open = false)}
        />
      </form>
    </Window>
  )
}
