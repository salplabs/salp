import { Show } from 'solid-js'

/** What the connection does, and the Minecraft settings Salp changes for it. */
export function AboutMinecraftConnection(props: {
  /** Minecraft connects its worlds to another debugger now. */
  replaces?: boolean
  /** The Minecraft editions Salp changes, by name. */
  games: readonly string[]
}) {
  const settings = () =>
    props.games.length > 1
      ? `the Creator settings of ${props.games.join(' and ')}`
      : `${props.games[0] ?? 'Minecraft'}’s Creator settings`
  return (
    <>
      Builds reload your world by themselves, and you can debug scripts and see performance. For
      this, Salp turns on “Attach Debugger on Load” and “Enable Client Diagnostics” in {settings()}.
      <Show when={props.replaces}>
        <span class="mt-1 block text-[var(--salp-warning)]">
          Minecraft already connects to another debugger, such as VS Code’s. This replaces it.
        </span>
      </Show>
    </>
  )
}
