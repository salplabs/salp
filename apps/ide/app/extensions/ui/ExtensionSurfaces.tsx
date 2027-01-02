import { createEffect, createSignal, Errored, For, Show, untrack } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { Button, ConfirmationDialog, Empty, Window } from '@salplabs/ui'
import { useSidebarPanelFocus } from '~/shell/sidebar/ui/SidebarContext'
import { SidebarPane } from '~/shell/sidebar/ui/SidebarPane'
import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import { ExtensionRoot } from './ExtensionRoot'

/** Every contributed view is owned by its registration, while docking moves its portal. */
export function ExtensionSurfaces(props: {
  runtime: UiExtensionHost
  mount(id: string): HTMLElement
  mounted?(id: string): boolean
}) {
  const [state, setState] = createSignal(untrack(() => props.runtime.getSnapshot()))
  createEffect(
    () => props.runtime,
    runtime => {
      const sync = () => {
        setState(runtime.getSnapshot())
      }
      sync()
      return runtime.subscribe(sync)
    }
  )
  const failure = (id: string) => (
    <Empty
      title="Extension view failed"
      description="Disable the extension to remove its views until the project opens again."
      actions={<Button onClick={() => props.runtime.disable(id)}>Disable extension</Button>}
    />
  )
  return (
    <>
      <For each={state().sidebars} keyed={sidebar => sidebar.id}>
        {sidebar => (
          <SidebarPane mount={props.mount(sidebar().id)}>
            <Show when={!props.mounted || props.mounted(sidebar().id)}>
              <ExtensionSidebar id={sidebar().id} extensionId={sidebar().extensionId}>
                <Errored fallback={() => failure(sidebar().extensionId)}>
                  <Show when={props.runtime.sidebarRenderer(sidebar().id)}>
                    {component => (
                      <Dynamic
                        component={component()}
                        close={() => props.runtime.closeSidebar(sidebar().id)}
                      />
                    )}
                  </Show>
                </Errored>
              </ExtensionSidebar>
            </Show>
          </SidebarPane>
        )}
      </For>
      <ConfirmationDialog
        ticket={state().confirmation}
        onResolve={(id, confirmed) => props.runtime.resolveConfirmation(Number(id), confirmed)}
      />
      <For each={state().windows} keyed={window => window.id}>
        {window => (
          <Window
            open={window().open}
            title={window().title}
            icon={window().icon}
            description={window().description}
            onOpenChange={open => {
              if (!open) props.runtime.closeWindow(window().id)
            }}
            size="lg"
            bodyPadding={false}
          >
            <ExtensionRoot
              id={window().extensionId}
              class="min-h-80"
              data-extension-window={window().id}
            >
              <Errored fallback={() => failure(window().extensionId)}>
                <Show when={props.runtime.windowRenderer(window().id)}>
                  {component => (
                    <Dynamic
                      component={component()}
                      close={() => props.runtime.closeWindow(window().id)}
                    />
                  )}
                </Show>
              </Errored>
            </ExtensionRoot>
          </Window>
        )}
      </For>
    </>
  )
}

function ExtensionSidebar(props: { id: string; extensionId: string; children: JSX.Element }) {
  let root: HTMLElement | undefined
  // The keyed owner retains this registration ID for its whole lifetime.
  useSidebarPanelFocus(
    untrack(() => props.id),
    () =>
      root
        ?.querySelector<HTMLElement>('textarea,input,button,[tabindex="0"]')
        ?.focus({ preventScroll: true })
  )
  return (
    <ExtensionRoot
      id={props.extensionId}
      ref={element => {
        root = element
      }}
      class="flex h-full min-h-0 min-w-0 flex-col"
      data-extension-sidebar={props.id}
    >
      {props.children}
    </ExtensionRoot>
  )
}
