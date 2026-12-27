import { createSignal, For, Show, untrack } from 'solid-js'
import { Button, Icon, Select, ToolbarButton } from '@salpland/ui'
import {
  cssColor,
  poolColor,
  shortIdentifier
} from '../../../../app/features/structure/jigsaw/jigsawModel'
import { share } from '../../../../app/features/structure/jigsaw/poolAliases'
import { WeightField } from './PoolAliasEditor'
import { JigsawNote, JigsawSection, PoolField } from './JigsawFields'
import { NewPieceForm } from './NewPieceForm'
import {
  elementIcon,
  elementLabel,
  selectedPool,
  templateItems,
  type InspectorScope
} from './inspectorModel'

export function PoolInspector(props: { scope: InspectorScope }) {
  const scope = untrack(() => props.scope),
    e = scope.editor
  const pool = () => selectedPool(e)!
  const [creating, setCreating] = createSignal(false)
  return (
    <>
      <JigsawSection
        scope={scope}
        label="Pieces"
        icon="box"
        meta={String(pool().elements.length)}
        description="One piece is drawn by weight. If it does not fit, the next one is tried."
      >
        <Show when={!pool().elements.length && !creating()}>
          <JigsawNote>
            No pieces yet. Add a structure file of this pack, or build a new one.
          </JigsawNote>
        </Show>
        <For each={pool().elements} keyed={entry => entry.index}>
          {entry => (
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="flex h-6 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1 text-left hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)]"
                onClick={() => {
                  if (scope.isCurrent())
                    e.select({ kind: 'element', pool: pool().identifier, index: entry().index })
                }}
              >
                <Icon
                  name={elementIcon(entry())}
                  size="sm"
                  style={{ color: cssColor(poolColor(pool().identifier)) }}
                />
                <span class="truncate">{elementLabel(entry())}</span>
              </button>
              <WeightField
                label={`Weight piece ${entry().index + 1}`}
                value={entry().weight}
                share={share(entry().weight, pool().elements)}
                disabled={e.busy[0]()}
                onCommit={value =>
                  scope.write(() =>
                    e.updateElement(
                      pool().identifier,
                      entry().index,
                      ['weight'],
                      value,
                      'piece weight'
                    )
                  )
                }
              />
              <ToolbarButton
                size="xs"
                icon="trash-2"
                label={`Remove piece ${entry().index + 1}`}
                tooltip="Remove"
                disabled={e.busy[0]()}
                onClick={() => scope.write(() => e.removeElement(pool().identifier, entry().index))}
              />
            </div>
          )}
        </For>
        <Select
          size="xs"
          class="w-full"
          ariaLabel="Add a structure file"
          placeholder="Add a structure file…"
          value={null}
          options={templateItems(e)}
          disabled={e.busy[0]() || !templateItems(e).length}
          onValueChange={value => {
            if (value) scope.write(() => e.addTemplateToPool(pool().identifier, value))
          }}
        />
        <Show
          when={creating()}
          fallback={
            <div class="flex flex-wrap items-center gap-1">
              <Button
                size="xs"
                variant="soft"
                icon="plus"
                disabled={e.busy[0]()}
                onClick={() => setCreating(true)}
              >
                New piece
              </Button>
              <Show when={!pool().elements.some(element => element.kind === 'empty')}>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="circle-slash"
                  disabled={e.busy[0]()}
                  onClick={() => scope.write(() => e.addEmptyToPool(pool().identifier))}
                >
                  Nothing
                </Button>
                <JigsawNote>Sometimes place nothing, so arms end early.</JigsawNote>
              </Show>
            </div>
          }
        >
          <NewPieceForm scope={scope} pool={pool().identifier} onDone={() => setCreating(false)} />
        </Show>
      </JigsawSection>
      <JigsawSection
        scope={scope}
        label="Fallback"
        icon="corner-down-right"
        meta={shortIdentifier(pool().fallback ?? '') || 'None'}
      >
        <PoolField
          scope={scope}
          label="Fallback pool"
          description="Used when no piece fits, for example to close off a hallway."
          placeholder="None"
          clearable
          value={pool().fallback ?? ''}
          exclude={pool().identifier}
          disabled={e.busy[0]()}
          onPick={value => scope.write(() => e.setFallback(pool().identifier, value || null))}
        />
      </JigsawSection>
    </>
  )
}
