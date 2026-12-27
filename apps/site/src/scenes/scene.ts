// Guide text is in the HTML. The model or terminal player loads near the viewport.
import type { StageModel } from './modelStage'
import { mix, stepProgress, whileVisible } from './progress'
import type { Tracks } from './schema'

export type SceneSource = { model: StageModel; size: number; tracks: Tracks }

/** A step begins when its top passes this share of the screen. */
const READING_LINE = 0.6

/** Tells how far a reader is in a scene, counted in steps. */
function reader(scene: HTMLElement) {
  const steps = [...scene.querySelectorAll<HTMLElement>('[data-step]')]
  return () => {
    const { top, height: end } = scene.getBoundingClientRect()
    const starts = steps.map(step => step.getBoundingClientRect().top - top)
    return stepProgress(starts, end, innerHeight * READING_LINE - top)
  }
}

async function playTerminal(scene: HTMLElement, screen: HTMLElement) {
  const { createTerminal } = await import('./terminal')
  const show = createTerminal(screen)
  const progress = reader(scene)
  whileVisible(
    [screen],
    delta => show(progress(), delta),
    () => {}
  )
}

async function playModel(scene: HTMLElement) {
  const [{ createMobStage }, { poseAt }] = await Promise.all([
    import('./modelStage'),
    import('./tracks')
  ])
  const { model, size, tracks } = JSON.parse(
    scene.querySelector('[data-scene-source]')!.textContent!
  ) as SceneSource
  const canvas = scene.querySelector('canvas')!
  const progress = reader(scene)
  const { draw, rest } = await createMobStage(canvas, { mob: model })

  /** Progress in steps. It glides, because the steps of a mouse wheel would look jerky. */
  let at: number | undefined
  whileVisible(
    [canvas],
    (delta, clock) => {
      const wanted = progress()
      at = at === undefined ? wanted : mix(at, wanted, 1 - Math.exp(-delta * 9))
      // The panel is a stage of its own, so the mob looks the same wherever it floats.
      const width = canvas.clientWidth
      const height = canvas.clientHeight
      const pose = poseAt(tracks, at)
      const placement = {
        mob: 'mob' as const,
        x: 0.5,
        y: 0.5,
        unit: (Math.min(width, height) / size / height) * pose.zoom,
        ...pose,
        at,
        turn: pose.turn + Math.sin(clock * 0.5) * 0.08
      }
      draw([placement], delta, new DOMRect(0, 0, width, height), { width, height })
      canvas.dataset.drawn = ''
    },
    () => {
      rest()
      at = undefined
    }
  )
}

for (const scene of document.querySelectorAll<HTMLElement>('[data-scene].is-live')) {
  const near = new IntersectionObserver(
    ([entry]) => {
      if (!entry!.isIntersecting) return
      near.disconnect()
      const screen = scene.querySelector<HTMLElement>('[data-terminal]')
      const play = screen ? playTerminal(scene, screen) : playModel(scene)
      play.catch(error => {
        scene.classList.remove('is-live')
        console.warn('The scene could not start.', error)
      })
    },
    { rootMargin: '100% 0px' }
  )
  near.observe(scene)
}
