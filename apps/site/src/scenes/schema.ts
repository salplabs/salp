import { z } from 'astro/zod'

const inOrder = (keys: { at: number }[]) =>
  keys.every((key, index) => !index || key.at > keys[index - 1]!.at)

const track = z
  .array(z.object({ at: z.number().min(0), value: z.number() }).strict())
  .min(1)
  .refine(inOrder, { message: 'Keys must be in order.' })

const jsonObject = z.record(z.string(), z.json())

/** A guide's `scene.json`: one model, and how it changes as the reader scrolls. */
export const sceneSchema = z
  .object({
    /** Files of the guide, relative to `scene.json`. An item's model is not part of its pack. */
    geometry: z.string().optional(),
    texture: z.string().optional(),
    /** Shows a mob of the landing page instead of a model of the guide's own. */
    mob: z.enum(['lull']).optional(),
    /** The animation to play, by its name in the animation file. Blocks have none. */
    animation: z.object({ file: z.string(), clip: z.string() }).strict().optional(),
    /** A bone that shines while `lit` is up, `y` units from its pivot. */
    glow: z.object({ bone: z.string(), y: z.number(), color: z.string() }).strict().optional(),
    /** A particle effect that rises from a bone, `y` units from its pivot. */
    effect: z
      .object({
        file: z.string(),
        texture: z.string(),
        bone: z.string(),
        y: z.number(),
        /** What each step changes in the file, as a JSON merge patch. Later steps show the file as it is. */
        steps: z.array(jsonObject)
      })
      .strict()
      .optional(),
    /** How far each part starts from its parent, or from the first part if it has none. Without it, parts hang below the first one. */
    apart: z.number().positive().optional(),
    /** Parts that come and go: how much of each there is by step, from 0 to 1. */
    parts: z.record(z.string(), track).optional(),
    /** The height, in model units, that sits in the middle of the stage. */
    anchor: z.number(),
    /** How many model units fit on the stage. */
    size: z.number().positive(),
    /** Keys by step: `at: 1.5` is halfway through the second one. */
    tracks: z
      .object({
        /** From 0 to 1: parts joined, texture painted. */
        built: track,
        painted: track,
        /** Animation speed. */
        alive: track.optional(),
        /** Seconds into the animation, which then follows the reader instead of playing. */
        time: track.optional(),
        /** From 0 to 1: how strongly `glow` shines. */
        lit: track.optional(),
        /** Radians. */
        turn: track,
        tilt: track,
        /** How much larger than `size` says the model appears. */
        zoom: track.optional()
      })
      .strict()
  })
  .strict()
  .refine(({ mob, geometry, texture }) => (mob ? !geometry && !texture : geometry && texture), {
    message: 'A scene needs a geometry and a texture, or a mob.'
  })

/** A `scene.json` for guides without a model: a terminal that fills as the reader scrolls. */
export const terminalSchema = z
  .object({
    /** Commands with the lines they answer, by step like the keys of a track. */
    terminal: z
      .array(
        z
          .object({ at: z.number().min(0), command: z.string(), output: z.array(z.string()) })
          .strict()
      )
      .min(1)
      .refine(inOrder, { message: 'Commands must be in order.' })
  })
  .strict()

export type TerminalFile = z.infer<typeof terminalSchema>
export type SceneFile = z.infer<typeof sceneSchema>
export type Tracks = SceneFile['tracks']
