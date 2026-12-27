import { defineCollection } from 'astro:content'
import { glob } from 'astro/loaders'
import { z } from 'astro/zod'
import { sceneSchema, terminalSchema } from './scenes/schema'

/** Keep Nuxt-style `1.section/2.page` ids so ordering and URL stripping stay intact. */
function orderedId({ entry }: { entry: string }) {
  return entry.replace(/\\/g, '/').replace(/\.[^.]+$/, '')
}

const page = z.object({
  /** Short name for the sidebar and search. */
  title: z.string(),
  /** What people would search for: the page's heading, browser title and link preview. */
  headline: z.string(),
  description: z.string()
})

const docs = defineCollection({
  loader: glob({
    pattern: '**/*.{md,mdx}',
    base: './content/docs',
    generateId: orderedId
  }),
  schema: page
})

/** One folder per guide: its text, its scene and the pack it builds. */
const folderId = ({ entry }: { entry: string }) => entry.split('/')[0]!
const guides = defineCollection({
  loader: glob({ pattern: '*/index.mdx', base: './content/guides', generateId: folderId }),
  schema: page.extend({
    /** Name of the finished add-on, served from `/downloads`. */
    download: z.string(),
    /** Text of the download button, for guides that start from the add-on instead of ending with it. */
    downloadLabel: z.string().optional(),
    /** Place on `/guides`. Guides for the first steps have one and come before the others. */
    order: z.number().optional()
  })
})

/** One folder per post: its text, its screenshots and its cover. */
const blog = defineCollection({
  loader: glob({ pattern: '*/index.mdx', base: './content/blog', generateId: folderId }),
  schema: page.extend({
    publishedAt: z.coerce.date(),
    /** A name, or a name with what they do. */
    author: z
      .union([z.string(), z.object({ name: z.string(), role: z.string().optional() })])
      .transform(author =>
        typeof author === 'string' ? { name: author, role: undefined } : author
      ),
    /** What kind of post it is, such as `Alpha launch`. */
    eyebrow: z.string().optional(),
    /** Who or what it is for. */
    tags: z.array(z.string()).default([]),
    /** A 16:9 picture from the post's folder or `src/assets/blog`. Also its link preview. */
    cover: z.string().optional(),
    /** What the cover shows. Without it, screen readers skip the cover. */
    coverAlt: z.string().default(''),
    /** Shown by `astro dev` only. */
    draft: z.boolean().default(false)
  })
})
const scenes = defineCollection({
  loader: glob({ pattern: '*/scene.json', base: './content/guides', generateId: folderId }),
  schema: z.union([sceneSchema, terminalSchema])
})

export const collections = { docs, guides, blog, scenes }
