import { createSignal } from 'solid-js'
import { Button, Card, Empty } from '@salplabs/ui'
import { useWorkbenchModel } from './model'

export function EmptyExample() {
  const { setDialog } = useWorkbenchModel()
  const [filtered, setFiltered] = createSignal(true)
  return (
    <Card
      title="Empty & unavailable states"
      description="One presentation for workspace, sidebar, and compact feedback."
    >
      <div class="grid gap-4">
        <Empty
          icon="folder-open"
          title="A place for your next idea"
          description="Create a resource to begin working."
          actions={
            <Button icon="plus" onClick={() => setDialog(true)}>
              New resource
            </Button>
          }
        />
        <div class="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
          <Empty
            variant="sidebar"
            compact
            icon="search-x"
            title={filtered() ? 'No matching extensions' : 'No extensions in this project'}
            actions={
              filtered() ? (
                <Button variant="ghost" size="xs" onClick={() => setFiltered(false)}>
                  Clear filter
                </Button>
              ) : undefined
            }
          />
          <Empty
            variant="sidebar"
            compact
            tone="warning"
            icon="monitor"
            title="Available on desktop"
            description="This capability uses your local filesystem."
          />
        </div>
        <Empty
          variant="inline"
          icon="circle-check"
          title="No problems found"
          description="Your workspace is ready."
        />
      </div>
    </Card>
  )
}
