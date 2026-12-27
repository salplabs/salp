import { Card, LoadingState, Progress, SkeletonRows } from '@salpland/ui'

export function LoadingExample() {
  return (
    <Card
      class="col-span-full"
      title="Loading states"
      description="The same accessible status works for background tasks, contained sections and a full editor area. Skeletons are decorative."
    >
      <div class="grid gap-6 md:grid-cols-3">
        <div class="space-y-3">
          <p class="text-xs text-[var(--salp-text-muted)]">Inline task</p>
          <LoadingState label="Checking project folders…" variant="inline" />
        </div>
        <div class="space-y-3">
          <p class="text-xs text-[var(--salp-text-muted)]">Contained form</p>
          <LoadingState label="Loading settings" description="Fetching schema help.">
            <SkeletonRows rows={3} variant="form" />
          </LoadingState>
        </div>
        <div class="space-y-3">
          <p class="text-xs text-[var(--salp-text-muted)]">Available editor area</p>
          <div class="flex h-44 rounded-lg border border-[var(--salp-border)]">
            <LoadingState
              label="Opening editor"
              description="Your unsaved draft stays in the shared document."
              variant="fill"
            />
          </div>
        </div>
      </div>
      <div class="mt-6 grid gap-6 md:grid-cols-3">
        <div class="space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Known total</p>
          <Progress label="Importing files" max={20} value={13} />
        </div>
        <div class="space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Unknown total</p>
          <Progress label="Reading release metadata" />
        </div>
        <div class="space-y-2">
          <p class="text-xs text-[var(--salp-text-muted)]">Tones</p>
          <Progress label="Build passed" tone="success" size="xs" value={100} />
          <Progress label="Build failed" tone="danger" size="xs" value={64} />
        </div>
      </div>
    </Card>
  )
}
