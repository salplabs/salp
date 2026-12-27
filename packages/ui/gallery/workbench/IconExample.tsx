import { For } from 'solid-js'
import { Card, Divider, Icon, ToolbarButton } from '@salpland/ui'

export function IconExample() {
  return (
    <>
      <Card
        class="col-span-full"
        title="Dividers & icons"
        description="Quiet separation and a consistent icon scale."
      >
        <div class="grid grid-cols-2 gap-10 max-md:grid-cols-1">
          <div class="flex min-w-0 flex-col gap-5">
            <div class="text-xs text-[var(--salp-text-muted)]">
              Plain, labeled, or centered on an icon.
            </div>
            <Divider spacing="none" />
            <Divider label="Resources" spacing="none" />
            <Divider icon="layers" spacing="none" aria-label="Resource sections" />
          </div>
          <div class="flex min-w-0 flex-col gap-5">
            <div
              class="flex items-center gap-5 text-[var(--salp-text-muted)]"
              aria-label="Icon sizes"
            >
              <For each={[12, 14, 16, 20, 24]}>
                {size => <Icon name="box" size={size} label={`${size} pixel resource icon`} />}
              </For>
            </div>
            <div class="flex h-8 items-center gap-2" aria-label="Resource toolbar">
              <ToolbarButton icon="folder-open" label="Open resources" variant="ghost" />
              <ToolbarButton icon="plus" label="Add resource" variant="ghost" />
              <Divider orientation="vertical" decorative spacing="xs" />
              <ToolbarButton icon="search" label="Search resources" variant="ghost" />
              <ToolbarButton icon="settings" label="Resource settings" variant="ghost" />
            </div>
            <p class="text-xs text-[var(--salp-text-dimmed)]">
              Shared by menus, toolbars, panels, and extension UI.
            </p>
          </div>
        </div>
      </Card>
    </>
  )
}
