import { Errored, lazy, Loading, Show } from 'solid-js'
import { Button, Dialog } from '@salplabs/ui'
import type { AboutDependencies } from '../runtime/serviceContracts'
const AboutWindow = lazy(() => import('./AboutWindow'))
export function AboutLauncher(props: { session: AboutDependencies }) {
  const close = () => {
    props.session.shell.dialogs.closeAbout()
  }
  return (
    <Show when={props.session.shell.dialogs.aboutOpen()}>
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
            native={props.session.library.workspace.runtimeKind() === 'tauri'}
            onClose={close}
            onOpenLicenses={version => props.session.shell.openLicenses(version)}
          />
        </Loading>
      </Errored>
    </Show>
  )
}
