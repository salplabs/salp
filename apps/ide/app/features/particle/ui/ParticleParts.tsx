import { Badge, ToolbarButton, ToolbarToggleButton, TreeRow, VirtualTree } from '@salplabs/ui'
import { Show } from 'solid-js'
import type { ParticlePart } from '../runtime/particleParts'
import { useParticle } from './ParticleContext'

/** Every effect that plays together. Picking one shows its recipe; the stage keeps playing all. */
export function ParticleParts() {
  const studio = useParticle().studio
  const name = (part: ParticlePart) =>
    part.depth === 0
      ? (studio.rootName() ?? 'This effect')
      : part.path === null
        ? `${part.name} (not found)`
        : part.name
  const current = () =>
    studio.parts.list().find(part => part.path !== null && part.path === studio.partPath())?.id ??
    null
  const soloed = (part: ParticlePart) => studio.parts.solo() === part.path
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <VirtualTree
        items={studio.parts.list()}
        itemKey={part => part.id}
        label="Effects that play together"
        rowLevel={part => part.depth + 1}
        rowDisabled={part => part.path === null}
        typeAheadLabel={name}
        focused={current()}
        selection={current() === null ? [] : [current()!]}
        onSelectionChange={(_, id) => id !== null && void studio.selectPart(id)}
        rowTooltip={item => item.path ?? 'Nothing in the project or the game has this identifier.'}
        renderRow={context => (
          <TreeRow
            label={name(context.item)}
            depth={context.item.depth}
            icon={context.item.path === null ? 'triangle-alert' : 'sparkles'}
            selected={context.selected}
            focused={context.focused}
            dimmed={context.item.path === null || !studio.parts.isShown(context.item.path)}
            actions={
              <Show when={context.item.path}>
                {path => (
                  <>
                    <ToolbarToggleButton
                      label={`Solo ${name(context.item)}`}
                      tooltip="Solo"
                      icon="focus"
                      size="xs"
                      pressed={soloed(context.item)}
                      onPressedChange={on => studio.parts.setSolo(on ? path() : null)}
                    />
                    <ToolbarButton
                      tooltip={studio.parts.muted(path()) ? 'Show' : 'Mute'}
                      label={`${studio.parts.muted(path()) ? 'Show' : 'Mute'} ${name(context.item)}`}
                      icon={studio.parts.muted(path()) ? 'eye-off' : 'eye'}
                      size="xs"
                      onClick={() => studio.parts.setMuted(path(), !studio.parts.muted(path()))}
                    />
                  </>
                )}
              </Show>
            }
          >
            <span class="min-w-0 truncate">{name(context.item)}</span>
            <Show when={context.item.event}>
              <span class="ms-1.5 min-w-0 shrink-[2] truncate font-mono text-3xs text-[var(--salp-text-dimmed)]">
                {context.item.event}
              </span>
            </Show>
            <Show when={studio.problems.part(context.item.path)}>
              <Badge shape="dot" tone="warning" class="ms-1.5" aria-label="Has problems" />
            </Show>
          </TreeRow>
        )}
      />
    </div>
  )
}
