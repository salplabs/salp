import { createSignal } from 'solid-js'
import { ActionList, Card, Surface } from '@salplabs/ui'

export function ActionListExample() {
  const [status, setStatus] = createSignal('Choose an action or use the arrow keys.')
  const [automatic, setAutomatic] = createSignal(true)
  return (
    <Card
      title="Inline action panels"
      description="The same descriptors as popup menus, with nested navigation and shortcuts."
    >
      <div class="flex flex-col items-start gap-3">
        <Surface variant="floating" class="w-full max-w-72">
          <ActionList
            ariaLabel="Resource actions example"
            groups={[
              [
                {
                  id: 'save',
                  label: 'Save resource',
                  iconName: 'save',
                  shortcuts: ['mod', 'S'],
                  onSelect: () => setStatus('Resource saved.')
                },
                {
                  id: 'export',
                  label: 'Export',
                  iconName: 'download',
                  children: [
                    [
                      {
                        id: 'world',
                        label: 'Minecraft world',
                        onSelect: () => setStatus('World export selected.')
                      },
                      {
                        id: 'template',
                        label: 'World template',
                        onSelect: () => setStatus('Template export selected.')
                      }
                    ]
                  ]
                }
              ],
              [
                {
                  id: 'automatic',
                  label: 'Save automatically',
                  checked: automatic(),
                  onCheckedChange: setAutomatic
                },
                { id: 'publish', label: 'Publish unavailable', iconName: 'upload', disabled: true }
              ]
            ]}
          />
        </Surface>
        <p role="status" class="text-xs text-[var(--salp-text-muted)]">
          {status()}
        </p>
      </div>
    </Card>
  )
}
