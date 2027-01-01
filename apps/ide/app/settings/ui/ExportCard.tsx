import { type JSX } from '@solidjs/web'
import { For, Show } from 'solid-js'
import type { ExportFormat } from '@salplabs/protocol'
import { Button, Checkbox, Field, Input, Select, ToolbarButton } from '@salplabs/ui'
import { packLabel } from '~/project/packLabels'
import { archivePlaceholders, isWorldFormat, type ProfileExportDraft } from '~/builds/profileEdits'
import { NameTemplateInput } from './NameTemplateInput'

const FORMATS: { value: ExportFormat; label: string; description: string }[] = [
  { value: 'mcaddon', label: '.mcaddon', description: 'Every selected pack in one file' },
  { value: 'mcpack', label: '.mcpack', description: 'One file per pack' },
  { value: 'mcworld', label: '.mcworld', description: 'A project world with its packs' },
  { value: 'mctemplate', label: '.mctemplate', description: 'A world template with its packs' }
]
/** One export, with every setting labelled where it's edited. */
export function ExportCard(props: {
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
