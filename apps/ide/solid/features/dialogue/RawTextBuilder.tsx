import {
  editRows,
  positions,
  type RowChange
} from '../../../app/features/dialogue/runtime/dialogueRows'
import {
  displayDialogueText,
  isDialogueRawText,
  type DialogueRawTextComponent,
  type DialogueRawTextKind
} from '../../../app/features/dialogue/model'
import {
  Button,
  Checkbox,
  Combobox,
  Input,
  MinecraftText,
  Select,
  Textarea,
  ToolbarButton,
  classes
} from '@salpland/ui'
import { For, Match, Show, Switch } from 'solid-js'
import { DialogueFormatCodes } from './DialogueFormatCodes'

const KINDS: { value: DialogueRawTextKind; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'translate', label: 'Translation' },
  { value: 'selector', label: 'Selector' },
  { value: 'score', label: 'Score' },
  { value: 'keybind', label: 'Keybind' },
  { value: 'nbt', label: 'NBT' },
  { value: 'with', label: 'Nested rawtext' }
]
const kind = (value: DialogueRawTextComponent): DialogueRawTextKind =>
  KINDS.slice(1).find(entry => entry.value in value)?.value ?? 'text'
function nested(value: unknown): { rawtext: DialogueRawTextComponent[] } {
  if (isDialogueRawText(value)) return value
  if (Array.isArray(value))
    return {
      rawtext: value.map(part =>
        typeof part === 'string' ? { text: part } : (part as DialogueRawTextComponent)
      )
    }
  return { rawtext: typeof value === 'string' ? [{ text: value }] : [] }
}
function restore(
  value: { rawtext: DialogueRawTextComponent[] },
  previous: unknown
): DialogueRawTextComponent['with'] {
  if (isDialogueRawText(previous)) return { ...previous, ...value }
  if (typeof previous === 'string' && value.rawtext.every(part => typeof part.text === 'string'))
    return value.rawtext.map(part => part.text).join('')
  if (Array.isArray(previous)) {
    if (previous.every(part => typeof part === 'string'))
      return value.rawtext.every(
        part => typeof part.text === 'string' && Object.keys(part).length === 1
      )
        ? value.rawtext.map(part => part.text!)
        : value
    return value.rawtext
  }
  return value
}
export function RawTextBuilder(props: {
  value: { rawtext: DialogueRawTextComponent[] }
  readOnly?: boolean
  langKeys: string[]
  nestedLevel?: number
  onChange(value: { rawtext: DialogueRawTextComponent[] }, change?: RowChange): void
}) {
  const edit = (
    index: number,
    patch: (value: DialogueRawTextComponent) => DialogueRawTextComponent,
    change?: RowChange
  ) => {
    if (props.readOnly) return
    props.onChange(
      {
        ...props.value,
        rawtext: props.value.rawtext.map((value, at) =>
          at === index ? patch(structuredClone(value)) : structuredClone(value)
        )
      },
      change
    )
  }
  const set = (index: number, key: string, value: unknown) =>
    edit(index, part => ({ ...part, [key]: value }))
  const move = (index: number, offset?: number) => {
    const before = props.value.rawtext
    const target = offset === undefined ? undefined : index + offset
    if (props.readOnly || (target !== undefined && (target < 0 || target >= before.length))) return
    const after = editRows(before, index, target)
    props.onChange({ ...props.value, rawtext: after }, { after, origins: positions(before, after) })
  }
  function updateNested(
    index: number,
    value: { rawtext: DialogueRawTextComponent[] },
    change?: RowChange
  ) {
    const restored = restore(value, props.value.rawtext[index]!.with)
    edit(
      index,
      part => ({ ...part, with: restored }),
      change?.after === value.rawtext && Array.isArray(restored)
        ? { ...change, after: restored }
        : change
    )
  }
  const changeKind = (index: number, next: DialogueRawTextKind) =>
    edit(index, value => {
      const previousKind = kind(value),
        prior = value[previousKind]
      const text =
        previousKind === 'score'
          ? (value.score?.name ?? '')
          : previousKind === 'with'
            ? displayDialogueText(prior, '')
            : typeof prior === 'string'
              ? prior
              : typeof value.text === 'string'
                ? value.text
                : ''
      if (next === 'score') return { score: { name: text || '@initiator', objective: 'objective' } }
      if (next === 'with') return { with: nested(text) }
      if (next === 'nbt') return { nbt: text || 'CustomName', entity: '@s' }
      return {
        [next]:
          text ||
          (next === 'translate'
            ? 'dialogue.key'
            : next === 'selector'
              ? '@initiator'
              : next === 'keybind'
                ? 'key.jump'
                : '')
      }
    })
  const preview = () => displayDialogueText(props.value, '')
  return (
    <div
      class={classes(
        'space-y-1.5',
        props.nestedLevel ? 'border-l-2 border-[var(--salp-divider-color)] pl-2' : ''
      )}
      aria-label="Rich text components"
    >
      <For each={props.value.rawtext} keyed={false}>
        {(part, index) => (
          <section
            aria-label={`Component ${index + 1}`}
            class="space-y-1.5 rounded-md border border-[var(--salp-border)] bg-[var(--salp-surface-muted)]/30 p-1.5"
          >
            <div class="flex items-center gap-1">
              <span class="flex size-5 shrink-0 items-center justify-center rounded bg-[var(--salp-surface-muted)] font-mono text-3xs text-[var(--salp-text-muted)]">
                {index + 1}
              </span>
              <Select
                ariaLabel="Component type"
                size="xs"
                class="min-w-0 flex-1"
                value={kind(part())}
                options={KINDS}
                disabled={props.readOnly}
                onValueChange={value => value && changeKind(index, value as DialogueRawTextKind)}
              />
              <Show when={kind(part()) === 'text'}>
                <DialogueFormatCodes
                  disabled={props.readOnly}
                  onInsert={code => set(index, 'text', `${part().text ?? ''}${code}`)}
                />
              </Show>
              <ToolbarButton
                label={`Move component ${index + 1} up`}
                tooltip="Move up"
                icon="chevron-up"
                size="xs"
                disabled={props.readOnly || index === 0}
                onClick={() => move(index, -1)}
              />
              <ToolbarButton
                label={`Move component ${index + 1} down`}
                tooltip="Move down"
                icon="chevron-down"
                size="xs"
                disabled={props.readOnly || index === props.value.rawtext.length - 1}
                onClick={() => move(index, 1)}
              />
              <ToolbarButton
                label={`Remove component ${index + 1}`}
                tooltip="Remove"
                icon="x"
                size="xs"
                disabled={props.readOnly}
                onClick={() => move(index)}
              />
            </div>
            <Switch>
              <Match when={kind(part()) === 'score'}>
                <div class="grid grid-cols-2 gap-1">
                  <Input
                    ariaLabel="Score selector"
                    placeholder="@initiator"
                    size="xs"
                    value={String(part().score?.name ?? '')}
                    readOnly={props.readOnly}
                    onValueChange={value => set(index, 'score', { ...part().score, name: value })}
                  />
                  <Input
                    ariaLabel="Score objective"
                    placeholder="objective"
                    size="xs"
                    value={String(part().score?.objective ?? '')}
                    readOnly={props.readOnly}
                    onValueChange={value =>
                      set(index, 'score', { ...part().score, objective: value })
                    }
                  />
                </div>
              </Match>
              <Match when={kind(part()) === 'with'}>
                <RawTextBuilder
                  value={nested(part().with)}
                  langKeys={props.langKeys}
                  readOnly={props.readOnly}
                  nestedLevel={(props.nestedLevel ?? 0) + 1}
                  onChange={(value, change) => updateNested(index, value, change)}
                />
              </Match>
              <Match when={kind(part()) === 'translate'}>
                <Combobox
                  ariaLabel="Translation key"
                  size="xs"
                  value={String(part().translate ?? '')}
                  query={String(part().translate ?? '')}
                  options={props.langKeys.map(value => ({ value, label: value }))}
                  readOnly={props.readOnly}
                  onQueryChange={value => set(index, 'translate', value)}
                  onValueChange={value => value && set(index, 'translate', value)}
                />
                <Show
                  when={part().with !== undefined}
                  fallback={
                    <Button
                      label="Add arguments"
                      icon="plus"
                      size="xs"
                      variant="ghost"
                      disabled={props.readOnly}
                      onClick={() => set(index, 'with', [''])}
                    />
                  }
                >
                  <p class="text-3xs font-medium text-[var(--salp-text-muted)]">
                    Arguments (%s, %1, …)
                  </p>
                  <RawTextBuilder
                    value={nested(part().with)}
                    readOnly={props.readOnly}
                    langKeys={props.langKeys}
                    nestedLevel={(props.nestedLevel ?? 0) + 1}
                    onChange={(value, change) => updateNested(index, value, change)}
                  />
                </Show>
              </Match>
              <Match when={kind(part()) === 'nbt'}>
                <Input
                  ariaLabel="NBT path"
                  size="xs"
                  value={String(part().nbt ?? '')}
                  readOnly={props.readOnly}
                  onValueChange={value => set(index, 'nbt', value)}
                />
                <div class="grid grid-cols-[6rem_minmax(0,1fr)] gap-1">
                  <Select
                    ariaLabel="NBT source"
                    size="xs"
                    value={'block' in part() ? 'block' : 'storage' in part() ? 'storage' : 'entity'}
                    options={['entity', 'block', 'storage'].map(value => ({
                      value,
                      label: value.charAt(0).toUpperCase() + value.slice(1)
                    }))}
                    disabled={props.readOnly}
                    onValueChange={value => {
                      if (value)
                        edit(index, entry => {
                          const {
                            entity: _entity,
                            block: _block,
                            storage: _storage,
                            ...rest
                          } = entry
                          return { ...rest, [value]: value === 'entity' ? '@s' : '' }
                        })
                    }}
                  />
                  <Input
                    ariaLabel="NBT source value"
                    size="xs"
                    value={String(part().block ?? part().storage ?? part().entity ?? '')}
                    readOnly={props.readOnly}
                    onValueChange={value =>
                      set(
                        index,
                        'block' in part() ? 'block' : 'storage' in part() ? 'storage' : 'entity',
                        value
                      )
                    }
                  />
                </div>
                <Checkbox
                  label="Interpret as rawtext"
                  size="xs"
                  checked={part().interpret === true}
                  disabled={props.readOnly}
                  onCheckedChange={value =>
                    edit(index, entry => {
                      if (value) return { ...entry, interpret: true }
                      const { interpret: _interpret, ...rest } = entry
                      return rest
                    })
                  }
                />
              </Match>
              <Match when={true}>
                <Textarea
                  ariaLabel={
                    kind(part()) === 'text'
                      ? 'Text'
                      : KINDS.find(entry => entry.value === kind(part()))!.label
                  }
                  size="xs"
                  rows={1}
                  autoResize
                  maxRows={6}
                  class={kind(part()) === 'text' ? '' : 'font-mono'}
                  value={String(part()[kind(part())] ?? '')}
                  readOnly={props.readOnly}
                  onValueChange={value => set(index, kind(part()), value)}
                />
              </Match>
            </Switch>
          </section>
        )}
      </For>
      <div class="flex items-center gap-2">
        <Button
          label="Add component"
          icon="plus"
          size="xs"
          variant="ghost"
          disabled={props.readOnly}
          onClick={() =>
            props.onChange({ ...props.value, rawtext: [...props.value.rawtext, { text: '' }] })
          }
        />
        <Show when={!props.nestedLevel && preview()}>
          <MinecraftText
            text={preview()}
            class="min-w-0 flex-1 truncate text-2xs text-[var(--salp-text-muted)]"
          />
        </Show>
      </div>
    </div>
  )
}
