import {
  mergeOverlayTriggerProps,
  Tooltip,
  Button,
  EmptyState,
  Icon,
  InspectorSection,
  ToolbarToggleButton
} from '@salpland/ui'
import { For, Show } from 'solid-js'
import { FiredByList } from '../studio/FiredBy'
import { useParticle } from './ParticleContext'

/** Which entities fire the effect, and from where; a shared effect says so. */
export function ParticleUsers() {
  const context = useParticle()
  const studio = context.studio
  const users = () => studio.users() ?? []
  const canDuplicate = () => !!studio.props.context?.writeText
  return (
    <InspectorSection
      label="Fired by"
      icon="film"
      meta={
        studio.users()
          ? users()
              .map(user => user.identifier.replace(/^[^:]+:/, ''))
              .join(', ') || 'No entity'
          : 'Looking…'
      }
      density="dense"
      collapsible
      open={studio.usersOpen[0]()}
      onOpenChange={open => studio.usersOpen[1](open)}
    >
      <Show when={users().length > 1 && !context.readOnly()}>
        <div class="flex items-center gap-1.5 text-2xs text-[var(--salp-text-muted)]">
          <Icon name="circle-alert" size="xs" class="shrink-0" />
          <span class="min-w-0 flex-1">{`${users().length} entities use this effect. Editing it changes it for all of them.`}</span>
          <Show when={canDuplicate()}>
            <Button
              label="Duplicate"
              icon="copy"
              size="xs"
              variant="soft"
              onClick={() => void studio.duplicate()}
            />
          </Show>
        </div>
      </Show>
      <Show
        when={users().length}
        fallback={
          <Show when={studio.users()}>
            <EmptyState
              variant="inline"
              icon="film"
              title="No entity uses it"
              description="Add it to an entity's particles in Model Studio, then fire it from a clip or controller."
            />
          </Show>
        }
      >
        <For each={users()} keyed={user => user.path}>
          {user => {
            const testing = () => studio.previewSettings.entity?.path === user().path
            return (
              <div role="group" aria-label={user().identifier} class="flex min-w-0 flex-col">
                <div class="flex min-w-0 items-center gap-1">
                  <Tooltip
                    type="description"
                    content={user().path}
                    trigger={attributes => (
                      <button
                        {...mergeOverlayTriggerProps(attributes, {
                          onClick: () => studio.openUser(user())
                        })}
                        type="button"
                        class="min-w-0 flex-1 truncate rounded px-1 py-0.5 text-start font-mono text-2xs text-[var(--salp-text)] hover:bg-[var(--salp-state-hover)]"
                      >
                        {user().identifier}
                      </button>
                    )}
                  />
                  <ToolbarToggleButton
                    label={`Test on ${user().identifier}`}
                    tooltip="Test on"
                    icon="box"
                    size="xs"
                    pressed={testing()}
                    onPressedChange={on =>
                      studio.testOn(
                        on
                          ? {
                              path: user().path,
                              identifier: user().identifier,
                              locator:
                                user().firings.find(firing => firing.locator)?.locator ?? null
                            }
                          : null
                      )
                    }
                  />
                </div>
                <Show
                  when={user().firings.length}
                  fallback={
                    <p class="px-1 text-3xs text-[var(--salp-text-muted)]">
                      No clip or controller fires it.
                    </p>
                  }
                >
                  <FiredByList
                    label={`Where ${user().identifier} fires it`}
                    firings={user().firings}
                    onPick={firing => studio.openUser(user(), firing)}
                  />
                </Show>
              </div>
            )
          }}
        </For>
      </Show>
    </InspectorSection>
  )
}
