/** Plays a guide's terminal. Its HTML already holds every line; this only decides which ones show. */

/** Characters per second, and the seconds until a command answers. */
const TYPING = 24
const ANSWER = 0.4

type Run = { at: number; text: string }

/**
 * What a terminal shows at a step: how many commands, and how much of the newest one is
 * typed after `age` seconds. `answered` is whether its output is there too.
 */
export function terminalAt(runs: readonly Run[], at: number, age: number) {
  const shown = runs.findLastIndex(run => run.at <= at) + 1
  const text = runs[shown - 1]?.text ?? ''
  const typed = Math.min(text.length, Math.floor(age * TYPING))
  return { shown, typed, answered: age >= text.length / TYPING + ANSWER }
}

export function createTerminal(screen: HTMLElement) {
  const runs = [...screen.querySelectorAll<HTMLElement>('[data-at]')].map(run => {
    const command = run.querySelector<HTMLElement>('.terminal-command')!
    return { run, command, at: Number(run.dataset.at), text: command.textContent! }
  })
  let newest = 0
  let age = 0

  /** Types a command when the reader comes to it. Scrolling back only takes lines away. */
  return (at: number, delta: number) => {
    age += delta
    const { shown } = terminalAt(runs, at, age)
    if (shown !== newest) {
      age = shown > newest ? 0 : Infinity
      newest = shown
    }
    const { typed, answered } = terminalAt(runs, at, age)
    for (const [index, { run, command, text }] of runs.entries()) {
      const last = index === shown - 1
      run.hidden = index >= shown
      run.classList.toggle('is-typing', last && !answered)
      const visible = last ? text.slice(0, typed) : text
      if (command.textContent !== visible) command.textContent = visible
    }
    screen.scrollTop = screen.scrollHeight
  }
}
