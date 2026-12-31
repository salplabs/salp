import { createSignal } from 'solid-js'
import { Badge, Button, Card, Collapsible, CollapsibleCard, Input, Switch } from '@salplabs/ui'

export function CollapsibleExample() {
  const [enabled, setEnabled] = createSignal(true)
  const [open, setOpen] = createSignal(true)
  const [review, setReview] = createSignal(false)
  const [name, setName] = createSignal('example:firefly')
  return (
    <Card
      title="Collapsible content"
      description="Shared disclosures preserve drafts and keep header actions independent."
    >
      <div class="flex flex-col gap-3">
        <Collapsible label="Affected files" icon="files">
          <ul class="space-y-1">
            <li>BP/entities/firefly.json</li>
            <li>RP/entity/firefly.entity.json</li>
          </ul>
        </Collapsible>
        <CollapsibleCard
          title="Optional behavior"
          description="A form section with its own enable switch."
          icon="settings"
          open={enabled() && open()}
          onOpenChange={setOpen}
          triggerDisabled={!enabled()}
          actions={
            <Switch
              checked={enabled()}
              onCheckedChange={value => {
                setEnabled(value)
                if (value) setOpen(true)
              }}
              ariaLabel="Enable optional behavior"
            />
          }
        >
          <Input label="Behavior identifier" value={name()} onValueChange={setName} />
        </CollapsibleCard>
        <CollapsibleCard
          title={
            <span class="inline-flex items-center gap-2">
              Review changes
              <Badge label={2} size="xs" />
            </span>
          }
          icon="file-diff"
          ariaLabel="Review changes"
          open={review()}
          onOpenChange={setReview}
          density="compact"
          padding="none"
          actions={
            <Button size="xs" variant="ghost" onClick={() => setReview(true)}>
              Review
            </Button>
          }
        >
          <ul class="divide-y divide-[var(--salp-divider-color)] text-xs">
            <li class="px-3 py-2">Entity definition</li>
            <li class="px-3 py-2">Client resources</li>
          </ul>
        </CollapsibleCard>
      </div>
    </Card>
  )
}
