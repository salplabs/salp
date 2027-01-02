import type { APIRoute, GetStaticPaths } from 'astro'
import { getCollection } from 'astro:content'
import { BLOG_PAGE, blogImage, blogPath, getPosts } from '../../lib/blog'
import { docsPublicPath, readSectionTitles } from '../../lib/docs'
import { GUIDES_PAGE, guidePath } from '../../lib/guides'
import { DOWNLOAD_PAGE } from '../../lib/release'
import { drawOgCard, drawOgCover, type OgCard } from '../../lib/ogCard'

/** One link preview per page: `/og/home.png`, `/og/docs/….png`, `/og/guides/….png` and `/og/blog/….png`. */
export const getStaticPaths: GetStaticPaths = async () => {
  const sections = readSectionTitles()
  const docs = (await getCollection('docs')).map(({ id, data }) => ({
    params: { slug: docsPublicPath(id).slice(1) },
    props: {
      card: { area: 'Docs', section: sections[id.split('/')[0]!] ?? 'Docs', title: data.headline }
    }
  }))
  const guides = (await getCollection('guides')).map(({ id, data }) => ({
    params: { slug: guidePath(id).slice(1) },
    props: { card: { area: 'Guides', section: data.title, title: data.headline } }
  }))
  const posts = (await getPosts()).map(({ id, data }) => ({
    params: { slug: blogPath(id).slice(1) },
    props: {
      card: { area: 'Blog', section: data.eyebrow ?? 'Blog', title: data.headline },
      cover: data.cover && blogImage(id, data.cover).path
    }
  }))
  return [
    { params: { slug: 'home' }, props: { card: undefined } },
    {
      params: { slug: 'guides' },
      props: { card: { area: 'Guides', section: 'Step by step', title: GUIDES_PAGE.headline } }
    },
    {
      params: { slug: 'blog' },
      props: { card: { area: 'Blog', section: 'News', title: BLOG_PAGE.headline } }
    },
    {
      params: { slug: 'download' },
      props: {
        card: { area: 'Download', section: 'Mac, Windows and Linux', title: DOWNLOAD_PAGE.headline }
      }
    },
    ...docs,
    ...guides,
    ...posts
  ]
}

export const GET: APIRoute<{ card: OgCard; cover?: string }> = async ({ props }) =>
  new Response(
    new Uint8Array(await (props.cover ? drawOgCover(props.cover) : drawOgCard(props.card))),
    {
      headers: { 'Content-Type': 'image/png' }
    }
  )
