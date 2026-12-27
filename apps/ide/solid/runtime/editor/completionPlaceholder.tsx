import { completionDocumentationPlaceholder } from '@salpland/codemirror-lsp'
import { LoadingState, SkeletonRows } from '@salpland/ui'
import { render } from '@solidjs/web'

/** Show the shared loading state while slow completion documentation resolves. */
export const completionLoadingPlaceholder = completionDocumentationPlaceholder.of(view => {
  const dom = view.dom.ownerDocument.createElement('div')
  const destroy = render(
    () => (
      <LoadingState label="Loading documentation" class="items-stretch gap-2 p-0">
        <SkeletonRows rows={3} />
      </LoadingState>
    ),
    dom
  )
  return { dom, destroy }
})
