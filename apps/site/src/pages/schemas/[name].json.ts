import type { APIRoute, GetStaticPaths } from 'astro'
import extension from '../../../../../crates/bedrock/bedrock_data/schema/extensionManifest/main.json'
import theme from '../../../../../docs/schemas/theme.v1.schema.json'

export const getStaticPaths: GetStaticPaths = () => [
  { params: { name: 'extension-manifest.v1.schema' }, props: { schema: extension } },
  { params: { name: 'theme.v1.schema' }, props: { schema: theme } }
]

export const GET: APIRoute = ({ props }) =>
  new Response(JSON.stringify(props.schema, null, 2), {
    headers: { 'Content-Type': 'application/schema+json; charset=utf-8' }
  })
