import { Errored, lazy, Loading, Show } from 'solid-js'
import { Button, Dialog } from '@salpland/ui'
import { useWindowModel } from './useWindowModel'
import type { WindowModel } from './contracts'
const AboutWindow = lazy(() => import('./AboutWindow'))
export type AboutModel = WindowModel<
  { open: boolean; native: boolean },
  { close(): void; openLicenses(version?: string): Promise<void> }
>
export function AboutLauncher(props: { model: AboutModel }) {
  const state = useWindowModel(() => props.model)
  return (
    <Show when={state().open}>
      <Errored
        fallback={(_cause, reset) => (
          <Dialog
            open
            title="About Salp"
            onOpenChange={open => {
              if (!open) props.model.commands.close()
            }}
          >
            <p role="alert">Could not load About.</p>
            <Button label="Retry About" onClick={reset} />
          </Dialog>
        )}
      >
        <Loading
          fallback={
            <Dialog
              open
              title="About Salp"
              onOpenChange={open => {
                if (!open) props.model.commands.close()
              }}
            >
              <p role="status">Loading About…</p>
            </Dialog>
          }
        >
          <AboutWindow
            native={state().native}
            onClose={() => props.model.commands.close()}
            onOpenLicenses={version => props.model.commands.openLicenses(version)}
          />
        </Loading>
      </Errored>
    </Show>
  )
}
