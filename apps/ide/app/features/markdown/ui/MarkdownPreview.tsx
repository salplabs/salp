import { Alert, Button, Empty, LoadingState } from '@salplabs/ui'
import { Errored, Loading, Show, untrack } from 'solid-js'
import { MarkdownView } from '~/workbench/markdown/ui/MarkdownView'
import type { DocumentStudioModel } from '~/workbench/studio/ui/documentStudio'
import { useDocumentStudio } from '~/workbench/studio/ui/useDocumentStudio'

export type MarkdownPreviewProps = {
  filePath: string
  text: string
  onOpenPath(path: string): void
  onOpenSource(): void
  onOpenSourceBeside(): void
}

export function MarkdownPreview(props: { model: DocumentStudioModel<MarkdownPreviewProps> }) {
  return (
    <Errored
      fallback={error => (
        <Alert tone="danger" title="Markdown preview failed" description={String(error())} />
      )}
    >
      <Loading fallback={<LoadingState label="Loading markdown" />}>
        <MarkdownPreviewContent model={props.model} />
      </Loading>
    </Errored>
  )
}

function MarkdownPreviewContent(props: { model: DocumentStudioModel<MarkdownPreviewProps> }) {
  const feature = useDocumentStudio(untrack(() => props.model))
  feature.connect({
    capabilities: {
      assetLinks: {
        openSource: () => feature.props.onOpenSource()
      }
    }
  })

  return (
    <div class="flex h-full min-h-0 flex-col bg-[var(--salp-surface)]">
      <div class="flex items-center gap-2 border-b border-[var(--salp-border)] px-3 py-1.5 text-xs text-[var(--salp-text-muted)]">
        <span class="min-w-0 flex-1 truncate font-mono">{feature.props.filePath}</span>
        <Button size="xs" variant="ghost" onClick={() => feature.props.onOpenSourceBeside()}>
          Edit beside
        </Button>
        <Button size="xs" variant="ghost" onClick={() => feature.props.onOpenSource()}>
          Edit source
        </Button>
      </div>
      <div class="min-h-0 flex-1 overflow-auto px-6 py-5">
        <div class="mx-auto max-w-3xl">
          <Show
            when={feature.props.text.trim().length > 0}
            fallback={
              <Empty
                title="Empty document"
                description="Edit the Markdown source to see a live preview here."
              />
            }
          >
            <MarkdownView
              text={feature.props.text}
              basePath={feature.props.filePath}
              document
              onOpen={path => feature.props.onOpenPath(path)}
            />
          </Show>
        </div>
      </div>
    </div>
  )
}
