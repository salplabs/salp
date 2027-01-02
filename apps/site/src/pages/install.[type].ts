import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { APIRoute, GetStaticPaths } from 'astro'

/** The CLI's install scripts: `/install.sh` and `/install.ps1`. */
export const getStaticPaths: GetStaticPaths = () =>
  ['sh', 'ps1'].map(type => ({ params: { type } }))

export const GET: APIRoute = ({ params }) =>
  new Response(readFileSync(join(process.cwd(), `../../scripts/install.${params.type}`)), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  })
