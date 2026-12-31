import { createMemo, createSignal, Show, untrack } from 'solid-js'
import { Alert, Button, ChoiceCards, InspectorSection, Select } from '@salplabs/ui'
import type { JigsawEditor } from '../../../../app/features/structure/jigsaw/createJigsawEditor'
import {
  LOCATION_PRESETS,
  RARITY_PRESETS,
  spacingSummary
} from '../../../../app/features/structure/jigsaw/jigsawSetup'
import { SET_ROOT, STRUCTURE_ROOT } from '../../../../app/features/structure/jigsaw/jigsawEdits'
import { jsonField, objectValue, templateItems } from './inspectorModel'

const NOT_YET = 'none'

/**
 * What an empty worldgen file shows instead of an outline: the few choices that
 * turn it into a structure (or set) that works, everything else at a default.
 */
export function JigsawStart(props: {
  editor: JigsawEditor
  path: string
  readonly: boolean
  onInspect(): void
  onOpenSource(path: string): void
}) {
  const e = untrack(() => props.editor)
  const raw = createMemo(async () => {
    const path = props.path
    void e.assembly()
    return { source: await e.readJson(path) }
  })
  const isSet = () => e.undefinedKind() === 'set'
  /** Setup would overwrite a definition the pack index merely could not use. */
  const obstacle = () => {
    const value = objectValue(raw().source)
    if (!value) return 'Salp cannot read this file. Fix it as text to edit it here.'
    const identifier = jsonField(
      value,
      isSet() ? SET_ROOT : STRUCTURE_ROOT,
      'description',
      'identifier'
    )
    return typeof identifier === 'string' &&
      (isSet() || jsonField(value, STRUCTURE_ROOT, 'start_pool') !== undefined)
      ? `Another file in this pack already defines ${identifier}.`
      : null
  }
  return (
    <div>
      <p class="px-3 pt-1 pb-2 text-2xs text-[var(--salp-text-muted)]">
        A few choices to begin with. You can change all of them later.
      </p>
      <Show
        when={!obstacle()}
        fallback={
          <div class="space-y-2 px-3 pb-3">
            <Alert tone="warning" title={obstacle()!} />
            <Button
              size="xs"
              variant="soft"
              icon="file-code-2"
              onClick={() => props.onOpenSource(props.path)}
            >
              Open as text
            </Button>
          </div>
        }
      >
        <Show when={isSet()} fallback={<StructureStart {...props} />}>
          <SetStart {...props} />
        </Show>
      </Show>
    </div>
  )
}

type StartProps = { editor: JigsawEditor; readonly: boolean; onInspect(): void }

function StructureStart(props: StartProps) {
  const e = untrack(() => props.editor)
  const [location, setLocation] = createSignal('surface')
  const [template, setTemplate] = createSignal<string | null>(null)
  const [rarity, setRarity] = createSignal('uncommon')
  const disabled = () => props.readonly || e.busy[0]()
  const create = async () => {
    const made = await e.setUpStructure({
      location: LOCATION_PRESETS.find(preset => preset.id === location())!,
      template: template(),
      rarity: RARITY_PRESETS.find(preset => preset.id === rarity())
    })
    if (made) props.onInspect()
  }
  return (
    <>
      <InspectorSection density="dense" icon="map-pin" label="Where does it generate?">
        <ChoiceCards
          compact
          ariaLabel="Where it generates"
          class="grid-cols-1! gap-1!"
          value={location()}
          options={LOCATION_PRESETS.map(preset => ({
            value: preset.id,
            label: preset.label,
            icon: preset.icon
          }))}
          disabled={disabled()}
          onValueChange={setLocation}
        />
        <p class="text-2xs text-[var(--salp-text-muted)]">
          {LOCATION_PRESETS.find(preset => preset.id === location())!.description}
        </p>
      </InspectorSection>
      <InspectorSection density="dense" icon="box" label="What does it start with?">
        <Select
          size="sm"
          label="First piece"
          ariaLabel="First piece"
          description={
            templateItems(e).length
              ? 'Every copy grows from this structure file.'
              : 'This pack has no structure files yet. The next step creates one.'
          }
          placeholder="Choose later"
          clearable
          value={template()}
          options={templateItems(e)}
          disabled={disabled() || !templateItems(e).length}
          onValueChange={setTemplate}
        />
      </InspectorSection>
      <InspectorSection density="dense" icon="dices" label="How often does it appear?">
        <RaritySelect
          value={rarity()}
          onValueChange={setRarity}
          disabled={disabled()}
          extra={{
            value: NOT_YET,
            label: 'Not yet',
            description: 'Only the /place command builds it.'
          }}
        />
      </InspectorSection>
      <div class="p-3">
        <Button
          tone="primary"
          size="sm"
          class="w-full"
          loading={e.busy[0]()}
          disabled={disabled()}
          onClick={() => void create()}
        >
          Set up structure
        </Button>
      </div>
    </>
  )
}

function SetStart(props: StartProps) {
  const e = untrack(() => props.editor)
  const structures = () => e.model()?.graph.structures ?? []
  const [chosen, setChosen] = createSignal<readonly string[]>([])
  const [rarity, setRarity] = createSignal('uncommon')
  const disabled = () => props.readonly || e.busy[0]()
  const create = async () => {
    const made = await e.setUpSet({
      structures: chosen(),
      rarity: RARITY_PRESETS.find(preset => preset.id === rarity())!
    })
    if (made) props.onInspect()
  }
  return (
    <>
      <InspectorSection
        density="dense"
        icon="puzzle"
        label="Which structures?"
        description="Each time a spot comes up, one of them is built there."
      >
        <Show
          when={structures().length}
          fallback={
            <Alert
              tone="info"
              title="No jigsaw structure in this pack yet"
              description="Create one first, or add it to this set later."
            />
          }
        >
          <ChoiceCards
            multiple
            compact
            ariaLabel="Structures in this set"
            class="grid-cols-1! gap-1.5!"
            value={chosen()}
            options={structures().map(entry => ({
              value: entry.identifier,
              label: entry.identifier,
              icon: 'puzzle'
            }))}
            disabled={disabled()}
            onValueChange={setChosen}
          />
        </Show>
      </InspectorSection>
      <InspectorSection density="dense" icon="dices" label="How often do they appear?">
        <RaritySelect value={rarity()} onValueChange={setRarity} disabled={disabled()} />
      </InspectorSection>
      <div class="p-3">
        <Button
          tone="primary"
          size="sm"
          class="w-full"
          loading={e.busy[0]()}
          disabled={disabled() || (!!structures().length && !chosen().length)}
          onClick={() => void create()}
        >
          Set up structure set
        </Button>
      </div>
    </>
  )
}

/** Named spacings; `extra` is a choice of the caller, such as a custom spacing. */
export function RaritySelect(props: {
  value: string
  onValueChange(value: string): void
  disabled?: boolean
  extra?: { value: string; label: string; description?: string }
}) {
  return (
    <Select
      size="xs"
      class="min-w-0 flex-1"
      ariaLabel="How often"
      value={props.value}
      options={[
        ...RARITY_PRESETS.map(preset => ({
          value: preset.id,
          label: preset.label,
          description: spacingSummary(preset.spacing)
        })),
        ...(props.extra ? [props.extra] : [])
      ]}
      disabled={props.disabled}
      onValueChange={value => {
        if (value) props.onValueChange(value)
      }}
    />
  )
}
