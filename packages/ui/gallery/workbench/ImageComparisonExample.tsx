import { createSignal } from 'solid-js'
import { Card, ImageComparison } from '@salpland/ui'

const tile = (leaf: string, trunk: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="${trunk}" d="M14 16h4v14h-4z"/><path fill="${leaf}" d="M8 2h16v6h4v14H4V8h4z"/><path fill="#ffffff" opacity=".13" d="M8 2h16v6H8zM4 8h8v8H4z"/></svg>`)}`
const before = tile('#56734c', '#805c3c'),
  after = tile('#76934e', '#986d44')

export function ImageComparisonExample() {
  const [position, setPosition] = createSignal(50)
  return (
    <Card
      title="Image comparison"
      description="Drag the divider or use arrow keys to compare asset changes."
    >
      <ImageComparison
        before={before}
        after={after}
        position={position()}
        onPositionChange={setPosition}
        class="h-72"
      />
    </Card>
  )
}
