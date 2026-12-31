import { createSignal } from 'solid-js'
import {
  Button,
  ButtonGroup,
  Card,
  ColorModeButton,
  ConfirmationDialog,
  Count,
  DropdownMenu,
  MenuToolbar,
  TabGroupHeader,
  type ConfirmationTicket
} from '@salplabs/ui'

export function CommandExample() {
  const [mode, setMode] = createSignal<'light' | 'dark'>('light')
  const [ticket, setTicket] = createSignal<ConfirmationTicket | null>(null)
  const [removed, setRemoved] = createSignal(0)
  const [expanded, setExpanded] = createSignal(true)
  const [bold, setBold] = createSignal(true)
  return (
    <Card
      title="Groups, menus & confirmation"
      description="Split actions, inline menu toolbars and a guarded destructive step."
    >
      <div class="space-y-5">
        <div class="space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Split action</p>
          <ButtonGroup ariaLabel="Build actions">
            <Button tone="primary" variant="solid" icon="hammer">
              Build pack
            </Button>
            <DropdownMenu
              ariaLabel="More build actions"
              groups={[
                [
                  { id: 'release', label: 'Build release', iconName: 'package' },
                  { id: 'watch', label: 'Watch changes', iconName: 'eye' }
                ]
              ]}
              renderTrigger={attributes => (
                <Button
                  {...attributes}
                  tone="primary"
                  variant="solid"
                  icon="chevron-down"
                  aria-label="More build actions"
                />
              )}
            />
          </ButtonGroup>
        </div>
        <div class="space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Menu toolbar</p>
          <MenuToolbar
            ariaLabel="Text formatting"
            groups={[
              [
                {
                  id: 'bold',
                  label: 'Bold',
                  iconName: 'letter-b',
                  checked: bold(),
                  onCheckedChange: setBold
                },
                { id: 'italic', label: 'Italic', iconName: 'italic', checked: false }
              ],
              [{ id: 'link', label: 'Insert link', iconName: 'link' }]
            ]}
          />
        </div>
        <div class="space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Tab group header · counts</p>
          <div class="flex items-center gap-3">
            <TabGroupHeader
              label="Entity files"
              expanded={expanded()}
              onExpandedChange={setExpanded}
              count={4}
              color="#d76845"
              dirty
            />
            <span class="text-xs text-[var(--salp-text-muted)]">
              Removed <Count value={removed()} />
            </span>
          </div>
        </div>
        <div class="flex items-center gap-2 border-t border-[var(--salp-divider-color)] pt-4">
          <Button
            variant="outline"
            tone="danger"
            icon="trash"
            onClick={() =>
              setTicket({
                id: Date.now(),
                title: 'Delete firefly.json?',
                description: 'The file moves to the system trash.',
                confirmLabel: 'Delete',
                danger: true
              })
            }
          >
            Delete resource
          </Button>
          <span class="ms-auto inline-flex items-center gap-1 text-xs text-[var(--salp-text-muted)]">
            Theme toggle <ColorModeButton mode={mode()} onModeChange={setMode} />
          </span>
        </div>
      </div>
      <ConfirmationDialog
        ticket={ticket()}
        onResolve={(_, confirmed) => {
          if (confirmed) setRemoved(count => count + 1)
          setTicket(null)
        }}
      />
    </Card>
  )
}
