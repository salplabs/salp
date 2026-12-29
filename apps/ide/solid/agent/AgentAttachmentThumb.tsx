import { createMemo, createEffect, createSignal, Show } from 'solid-js'
import { attachmentName } from '../../app/workbench/agent/attachmentPaths'
import { useAgentUi } from './AgentContext'

export const isImagePath = (path: string) =>
  !!attachmentName(path) && /\.(?:png|jpe?g|webp|gif)$/i.test(path)

/** A small preview of an attached image. */
export function AgentAttachmentThumb(props: { path: string }) {
  const ui = useAgentUi()
  const [url, setUrl] = createSignal<string | null>(null)
  createEffect(
    createMemo(() => props.path),
    path => {
      let active = true
      let made: string | null = null
      void ui.commands.readAttachment(ui.state.owner, path).then(bytes => {
        if (!active || !bytes) return
        made = URL.createObjectURL(new Blob([bytes.slice().buffer]))
        setUrl(made)
      })
      return () => {
        active = false
        if (made) URL.revokeObjectURL(made)
      }
    }
  )
  return (
    <Show when={url()}>
      {source => <img src={source()} alt="" class="-ms-1 size-5 shrink-0 rounded object-cover" />}
    </Show>
  )
}
