import { Button, Card, CommandPalette, ContextMenu, Icon, Kbd, Popover, Switch } from '@salplabs/ui'
import { WorkbenchMenuExample } from './MenuExample'
import { useWorkbenchModel } from './model'

export function OverlayExample() {
  const {
    groups,
    notify,
    setDialog,
    popover,
    setPopover,
    checked,
    setChecked,
    command,
    setCommand,
    commandQuery,
    setCommandQuery,
    filtered
  } = useWorkbenchModel()
  return (
    <>
      <Card title="Surfaces & navigation" description="Menus, dialogs, and contextual tools.">
        <div class="salp-gallery-stack flex min-w-0 flex-col gap-[1.125rem]">
          <div class="salp-gallery-row flex flex-wrap items-center gap-2">
            <WorkbenchMenuExample
              groups={groups()}
              onSelect={id => {
                if (id !== 'autosave') notify(id)
              }}
            />
            <Button variant="outline" onClick={() => setDialog(true)}>
              Open dialog
            </Button>
            <Popover
              open={popover()}
              onOpenChange={setPopover}
              title="Preview settings"
              description="Adjust your view of the world."
              ariaLabel="Preview settings"
              renderTrigger={attributes => (
                <Button {...attributes} variant="outline" icon="settings-2">
                  Popover
                </Button>
              )}
            >
              <Switch label="Show overlays" checked={checked()} onCheckedChange={setChecked} />
            </Popover>
          </div>
          <ContextMenu ariaLabel="Resource context menu" groups={groups()} onSelect={notify}>
            <div class="salp-gallery-context flex min-h-20 items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--salp-border-accented)] bg-[color-mix(in_srgb,var(--salp-surface-muted)_60%,transparent)] p-4 text-xs text-[var(--salp-text-muted)]">
              <Icon name="more-horizontal" />
              Right-click here, or press <Kbd keys={['Shift', 'F10']} />
            </div>
          </ContextMenu>
          <Button
            variant="outline"
            block
            icon="search"
            trailing={<Kbd keys={['mod', 'K']} />}
            onClick={() => setCommand(true)}
          >
            Find a command
          </Button>
          <p class="salp-gallery-note text-xs leading-5 text-[var(--salp-text-muted)]">
            Try a nested picker in the dialog. Escape dismisses the active surface and restores
            focus.
          </p>
        </div>
      </Card>
      <CommandPalette
        open={command()}
        onOpenChange={setCommand}
        title="Find a command"
        query={commandQuery()}
        onQueryChange={setCommandQuery}
        items={filtered()}
        onSelect={id => notify(`Command ${Number(id) + 1}`)}
      />
    </>
  )
}
