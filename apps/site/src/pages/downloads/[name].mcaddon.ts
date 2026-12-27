import type { APIRoute, GetStaticPaths } from 'astro'
import { getCollection } from 'astro:content'
import { packArchive } from '../../lib/packArchive'

export const getStaticPaths: GetStaticPaths = async () =>
  (await getCollection('guides')).map(({ id, data }) => ({
    params: { name: data.download },
    props: { guide: id }
  }))

export const GET: APIRoute<{ guide: string }> = ({ props, params }) =>
  new Response(new Uint8Array(packArchive(props.guide, params.name!)), {
    headers: { 'Content-Type': 'application/octet-stream' }
  })
