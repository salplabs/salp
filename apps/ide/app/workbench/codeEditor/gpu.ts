import type { EditorView } from '@salplabs/pegea'
import './editorTheme.css'
import { connectGpu, drawWithGpu } from '@salplabs/pegea/gpu'
import { useEditorGpu, watchGpuPreference } from '~/settings/idePreferences'

/** Starts the GPU before the first file is there, so that its editor does not wait. */
export function prepareGpu(): void {
  if (useEditorGpu()) void connectGpu()
}

/** Lets the GPU draw a view for as long as the user wants that. Without a GPU, the DOM does. */
export function followGpuPreference(view: EditorView): void {
  let stop: (() => void) | undefined
  view.onDispose(
    watchGpuPreference(isWanted => {
      if (isWanted) stop ??= drawWithGpu(view)
      else {
        stop?.()
        stop = undefined
      }
    })
  )
}
