import { getCollection, type CollectionEntry } from 'astro:content'
import type { ImageMetadata } from 'astro'
import { SITE_LINKS } from './siteLinks'

export type BlogPost = CollectionEntry<'blog'>

const images = import.meta.glob<ImageMetadata>(
  ['/content/blog/**/*.{avif,gif,jpeg,jpg,png,webp}', '/src/assets/blog/*.{jpg,png,webp}'],
  { eager: true, import: 'default' }
)

export const BLOG_PAGE = {
  headline: 'The Salp blog',
  description: 'What is new in Salp, how it works inside and what you can make with it.'
}
export const blogPath = (id: string) => `${SITE_LINKS.blog}/${id}`

/** Every published post, newest first. `astro dev` also lists drafts. */
export async function getPosts(): Promise<BlogPost[]> {
  const posts = await getCollection('blog', ({ data }) => import.meta.env.DEV || !data.draft)
  return posts.sort(
    (a, b) =>
      b.data.publishedAt.getTime() - a.data.publishedAt.getTime() || a.id.localeCompare(b.id)
  )
}

/** A picture from a post's folder, or else one that posts share in `src/assets/blog`. */
export function blogImage(id: string, file: string): { image: ImageMetadata; path: string } {
  const name = file.replace(/^\.\//, '')
  for (const path of [`/content/blog/${id}/${name}`, `/src/assets/blog/${name}`]) {
    const image = images[path]
    if (image) return { image, path }
  }
  throw new Error(`${name} is neither in content/blog/${id} nor in src/assets/blog`)
}

/** Dates in front matter have no time, so they are read as UTC, where they stay the same day. */
const dates = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' })
export const formatDate = (date: Date) => dates.format(date)
