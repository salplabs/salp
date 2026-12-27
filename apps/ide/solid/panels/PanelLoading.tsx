import { LoadingState, SkeletonRows } from '@salpland/ui'

export function PanelLoading(props: { label: string }) {
  return (
    <LoadingState label={props.label} variant="block">
      <SkeletonRows rows={3} />
    </LoadingState>
  )
}
