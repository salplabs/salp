import { For, Show } from 'solid-js'
import {
  TooltipArea,
  Badge,
  InspectorSection,
  PropertyRow,
  Select,
  Switch,
  ToolbarButton,
  classes
} from '@salplabs/ui'
import { NEIGHBOURS } from '../../../app/features/model/blockNeighbourhood'
import type { BlockStateValue } from '../../../app/features/model/blockPreview'
import type { ModelPreviewController } from './useModelRuntime'

const valueKey = (value: BlockStateValue) => `${typeof value}:${String(value)}`

/** A block's states as controls: the model its permutations pick follows them. */
export function ModelBlockStates(props: { preview: ModelPreviewController }) {
  const exposed = () => props.preview.exposed
  const set = (name: string, value: BlockStateValue) =>
    void exposed().setBlockStateValues({ ...exposed().blockStateValues(), [name]: value })
  return (
    <Show when={exposed().blockStates().length}>
      <div aria-label="Block states" class="flex min-w-0 flex-col">
        <InspectorSection
          label="Block states"
          icon="sliders-horizontal"
          density="dense"
          collapsible
          revealActions
          actions={
            <ToolbarButton
              label="Reset states"
              tooltip="Reset"
              icon="rotate-ccw"
              size="xs"
              onClick={() =>
                void exposed().setBlockStateValues(
                  Object.fromEntries(
                    exposed()
                      .blockStates()
                      .map(state => [state.name, state.values[0]!])
                  )
                )
              }
            />
          }
        >
          <PropertyRow label="Show as">
            <Select
              ariaLabel="Show the block as"
              size="xs"
              class="w-full"
              value={exposed().blockVisual()}
              options={[
                { value: 'placed', label: 'Placed' },
                { value: 'item', label: 'Item' },
                { value: 'embedded', label: 'Embedded' }
              ]}
              onValueChange={kind => {
                if (kind === 'placed' || kind === 'item' || kind === 'embedded')
                  void exposed().setBlockVisual(kind)
              }}
            />
          </PropertyRow>
          <PropertyRow label="Neighbours">
            <Select
              ariaLabel="Neighbours"
              size="xs"
              class="w-full"
              value={exposed().neighbourhood()}
              options={NEIGHBOURS.map(entry => ({ value: entry.id, label: entry.label }))}
              onValueChange={id => {
                const kind = NEIGHBOURS.find(entry => entry.id === id)
                if (kind) void exposed().setNeighbourhood(kind.id)
              }}
            />
          </PropertyRow>
          <Show when={exposed().cullingReport()}>
            {report => (
              <p class="text-3xs text-[var(--salp-text-muted)]">
                {report().culled
                  ? `Culling rules hide ${report().culled} face${report().culled === 1 ? '' : 's'} here.`
                  : 'No culling rule hides a face here.'}
                {report().skipped
                  ? ` ${report().skipped} rule(s) name box-UV cubes and cannot apply.`
                  : ''}
              </p>
            )}
          </Show>
          <For each={exposed().blockStates()}>
            {state => {
              const current = () => exposed().blockStateValues()[state.name]
              const boolean = () =>
                state.values.length === 2 && state.values.every(value => typeof value === 'boolean')
              return (
                <PropertyRow label={state.name} class="font-mono">
                  <Show
                    when={boolean()}
                    fallback={
                      <Select
                        ariaLabel={state.name}
                        size="xs"
                        class="w-full"
                        value={current() === undefined ? null : valueKey(current()!)}
                        options={state.values.map(value => ({
                          value: valueKey(value),
                          label: String(value)
                        }))}
                        onValueChange={key => {
                          const value = state.values.find(entry => valueKey(entry) === key)
                          if (value !== undefined) set(state.name, value)
                        }}
                      />
                    }
                  >
                    <Switch
                      ariaLabel={state.name}
                      size="sm"
                      checked={current() === true}
                      onCheckedChange={checked => set(state.name, checked)}
                    />
                  </Show>
                </PropertyRow>
              )
            }}
          </For>
        </InspectorSection>
        <Show when={exposed().blockPermutations().length}>
          <InspectorSection label="Permutations" icon="list-checks" density="dense" collapsible>
            <ol aria-label="Permutations" class="m-0 flex list-none flex-col gap-0.5 p-0 text-3xs">
              <For each={exposed().blockPermutations()}>
                {permutation => (
                  <li
                    class={classes(
                      'flex min-w-0 flex-col rounded px-1 py-0.5',
                      permutation.applies ? 'bg-[var(--salp-state-selected)]' : ''
                    )}
                  >
                    <div class="flex min-w-0 items-center gap-1">
                      <TooltipArea
                        class="min-w-0 flex-1 truncate text-[var(--salp-text-dimmed)]"
                        content={permutation.condition ?? 'no condition'}
                      >
                        <code>{permutation.condition ?? 'no condition'}</code>
                      </TooltipArea>
                      <Badge
                        size="xs"
                        variant="soft"
                        tone={permutation.applies ? 'success' : 'default'}
                        label={permutation.applies ? 'applies' : 'off'}
                      />
                    </div>
                    <span class="truncate font-mono text-[var(--salp-text-muted)]">
                      {permutation.components
                        .map(name => name.replace(/^minecraft:/, ''))
                        .join(', ')}
                    </span>
                  </li>
                )}
              </For>
            </ol>
          </InspectorSection>
        </Show>
      </div>
    </Show>
  )
}
