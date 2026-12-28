import type { EditorView } from '@salpland/pegea'
import './editorTheme.css'
import { connectGpu, drawWithGpu } from '@salpland/pegea/gpu'
import { preferenceSnapshot, subscribePreferences } from '~/utils/idePreferences'

/** Starts the GPU before the first file is there, so that its editor does not wait. */
export function prepareGpu(): void {
  if (preferenceSnapshot().editorGpuRendering) void connectGpu()
}

/** Lets the GPU draw a view for as long as the user wants that. Without a GPU, the DOM does. */
export function followGpuPreference(view: EditorView): void {
  let stop: (() => void) | undefined
  const update = () => {
    if (preferenceSnapshot().editorGpuRendering) stop ??= drawWithGpu(view)
    else {
      stop?.()
      stop = undefined
    }
  }
  update()
  view.onDispose(
    subscribePreferences((_, changed) => {
      if (changed === 'editorGpuRendering') update()
    })
  )
}
