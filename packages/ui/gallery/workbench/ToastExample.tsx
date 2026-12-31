import { createSignal } from 'solid-js'
import { Button, Card, ToastViewport, type ToastView } from '@salplabs/ui'

export function ToastExample() {
  // Toasts show over the page, so the example waits for a button.
  const [items, setItems] = createSignal<ToastView<string>[]>([])
  const [status, setStatus] = createSignal('Notifications stay controlled by their host.')
  const dismiss = (id: string) => setItems(current => current.filter(item => item.id !== id))
  return (
    <Card
      title="Controlled notifications"
      description="Stable updates, semantic actions and accessible feedback. They show in the bottom corner of the window; expiry stays with the canonical notification owner."
    >
      <div class="space-y-3">
        <div class="flex flex-wrap gap-2">
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              setItems(current => [
                ...current.filter(item => item.id !== 'save'),
                {
                  id: 'save',
                  title: 'Project saved',
                  description: 'All changes are now on disk.',
                  tone: 'success',
                  actions: [{ id: 'open', label: 'Open project', icon: 'folder-open' }]
                }
              ])
            }
          >
            Show success
          </Button>
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              setItems(current => [
                ...current.filter(item => item.id !== 'build'),
                {
                  id: 'build',
                  title: 'Building resource pack',
                  description: 'Waiting for the next build stage.',
                  tone: 'info',
                  progress: 60,
                  actions: [{ id: 'cancel', label: 'Cancel build' }]
                }
              ])
            }
          >
            Show progress
          </Button>
        </div>
        <ToastViewport
          items={items()}
          onDismiss={dismiss}
          onAction={(id, action) => {
            setStatus(action === 'open' ? 'Opened the project.' : 'Build canceled.')
            dismiss(id)
          }}
        />
        <p role="status" class="text-xs text-[var(--salp-text-muted)]">
          {status()}
        </p>
      </div>
    </Card>
  )
}
