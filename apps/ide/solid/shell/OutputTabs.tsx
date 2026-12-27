import { For, Show } from 'solid-js'
import { Icon, Spinner, TabsRoot, TabList, TabTrigger } from '@salpland/ui'
import type { WorkbenchHost, WorkbenchPanelTab } from '../runtime/host'
import { shellStyles as s } from './shell.styles'

export function OutputTabs(props: {
  tabs: WorkbenchPanelTab[]
  active: string | null
  host: WorkbenchHost
}) {
  return (
    <TabsRoot
      value={props.active ?? ''}
      onValueChange={props.host.commands.selectOutputTab}
      class="min-w-0 flex-1"
    >
      <TabList
        variant="panel"
        activeSurface="surface"
        size="sm"
        ariaLabel="Output panels"
        class={s.outputTabs}
      >
        <For each={props.tabs} keyed={tab => tab.id}>
          {tab => (
            <TabTrigger
              value={tab().id}
              id={`solid-output-tab-${tab().id}`}
              controlsId="solid-output-content"
            >
              <Show
                when={tab().status === 'busy'}
                fallback={<Icon name={tab().icon ?? 'panel-bottom'} />}
              >
                <Spinner size="xs" />
              </Show>
              {tab().label}
              <Show when={tab().badge}>
                <span class={s.tabBadge} data-tone={tab().badgeColor}>
                  {tab().badge}
                </span>
              </Show>
              <Show when={tab().status && tab().status !== 'busy'}>
                <span class={s.statusDot} data-tone={tab().status} />
              </Show>
            </TabTrigger>
          )}
        </For>
      </TabList>
    </TabsRoot>
  )
}
