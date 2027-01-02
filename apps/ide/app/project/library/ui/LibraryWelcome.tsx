import { Show } from 'solid-js'
import { ActionCard, SegmentedControl } from '@salplabs/ui'
import type { ProjectHubCapabilities } from '@salplabs/ide-runtime/protocol'
import { EDITOR_WORKFLOWS } from '~/files/editorDefaults'
import { updatePreference, usePreferenceValues } from '~/settings/idePreferences'
import { SalpChain } from './SalpChain'

/** Choosing Custom needs the list of file types, which is in the settings. */
const WORKFLOWS = EDITOR_WORKFLOWS.filter(workflow => workflow.value !== 'custom').map(
  ({ value, label }) => ({ value, label })
)

export function LibraryWelcome(props: {
  hub: ProjectHubCapabilities
  busy: boolean
  preparing: boolean
  canCreate: boolean
  onCreate(): void
  onOpen(): void
  onImport(): void
  onLink(): void
}) {
  const { editorWorkflow } = usePreferenceValues()
  return (
    <main class="@container grid min-h-full" data-testid="library-content">
      <div class="relative flex px-5 pt-36 pb-8 @2xl:items-center @2xl:ps-[11%] @2xl:pt-8">
        <SalpChain />
        <div class="relative w-full max-w-100">
          <h1 class="text-3xl font-semibold tracking-tight text-[var(--salp-text-highlighted)]">
            Welcome to Salp
          </h1>
          <p class="mt-1.5 text-sm text-[var(--salp-text-muted)]">The IDE for Minecraft add-ons.</p>
          <div class="-mx-3 mt-6 grid">
            <ActionCard
              data-testid="hub-create"
              variant="row"
              emphasis="primary"
              icon="plus"
              title="New project"
              description="Start with empty behavior and resource packs"
              disabled={!props.canCreate}
              loading={props.preparing}
              onClick={() => props.onCreate()}
            />
            <Show when={props.hub.canOpenFolder || props.hub.canUseNative}>
              <ActionCard
                data-testid="hub-open"
                variant="row"
                icon="folder-open"
                title="Open folder"
                description="Work on one add-on that is already on this device"
                disabled={props.busy}
                onClick={() => props.onOpen()}
              />
            </Show>
            <Show when={props.hub.canLinkLibrary}>
              <ActionCard
                data-testid="hub-link"
                variant="row"
                icon="folder-tree"
                title="Link a projects folder"
                description="Open a folder to store all of your add-ons in"
                disabled={props.busy}
                onClick={() => props.onLink()}
              />
            </Show>
            <ActionCard
              data-testid="hub-import"
              variant="row"
              icon="file-input"
              title="Import add-on"
              description="Open .mcaddon, .mcpack or single files"
              disabled={props.busy}
              onClick={() => props.onImport()}
            />
          </div>
          <div class="mt-5 border-t border-[var(--salp-divider-color)] pt-5">
            <p class="mb-2 text-sm font-medium text-[var(--salp-text-highlighted)]">
              Open files in
            </p>
            <SegmentedControl
              label="Open files in"
              layout="fill"
              value={editorWorkflow()}
              options={WORKFLOWS}
              onValueChange={value => updatePreference('editorWorkflow', value)}
            />
            {/* Room for two lines, so that choosing another option moves nothing. */}
            <p class="mt-2 min-h-10 text-xs leading-5 text-[var(--salp-text-muted)]">
              {EDITOR_WORKFLOWS.find(({ value }) => value === editorWorkflow())?.description}
            </p>
            <p class="text-xs leading-5 text-[var(--salp-text-muted)]">
              You can change this later in Settings.
            </p>
          </div>
        </div>
      </div>
    </main>
  )
}
