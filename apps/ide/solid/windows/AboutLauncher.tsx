import { Errored, lazy, Loading, Show } from 'solid-js'
import { Button, Dialog } from '@salplabs/ui'
import type { AboutDependencies } from '../runtime/serviceContracts'
const AboutWindow = lazy(() => import('./AboutWindow'))
export function AboutLauncher(props: { page: AboutDependencies }) {
  const close = () => {
    props.page.shell.aboutOpen = false
  }
  return (
    <Show when={props.page.shell.aboutOpen}>
      <Errored
        fallback={(_cause, reset) => (
          <Dialog
            open
            title="About Salp"
            onOpenChange={open => {
              if (!open) close()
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
                if (!open) close()
              }}
            >
              <p role="status">Loading About…</p>
            </Dialog>
          }
        >
          <AboutWindow
            native={props.page.library.workspace.runtimeKind() === 'tauri'}
            onClose={close}
            onOpenLicenses={version => props.page.shell.openLicenses(version)}
          />
        </Loading>
      </Errored>
    </Show>
  )
}
