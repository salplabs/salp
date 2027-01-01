import { Alert, Button, IssueList } from '@salplabs/ui'
import { Show } from 'solid-js'
import { useParticle } from './ParticleContext'

export function ParticleProblems() {
  const context = useParticle()
  const studio = context.studio
  const document = studio.document
  return (
    <div class="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
      <Show when={document.sourceConflict()}>
        <Alert
          tone="warning"
          title="Changed on disk"
          description="The file changed outside the studio. Your edits are kept until you choose."
          actions={
            <>
              <Button
                label="Reload external"
                size="xs"
                onClick={() => void document.resolveConflict(true)}
              />
              <Button
                label="Keep mine"
                size="xs"
                variant="ghost"
                onClick={() => void document.resolveConflict(false)}
              />
            </>
          }
        />
      </Show>
      <IssueList
        ariaLabel="Particle problems"
        emptyTitle="No problems"
        emptyDescription="The effect parses, its fields are valid and the preview raised no warnings."
        items={studio.problems.all().map(problem => ({
          id: problem.id,
          severity: problem.severity,
          message: problem.message,
          detail: problem.location,
          actionLabel: problem.section ? 'Show' : undefined,
          actionIcon: problem.section ? 'arrow-right' : undefined,
          onAction: problem.section
            ? () => studio.reveal(problem.section!, problem.event)
            : undefined
        }))}
      />
      <Show when={document.sourceError()}>
        <Button label="Open source" size="xs" variant="soft" onClick={studio.openSource} />
      </Show>
    </div>
  )
}
