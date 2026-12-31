# Salp website and public documentation

This Astro application prerenders the landing page at `/` and documentation at
`/docs`, guides at `/guides` and the blog at `/blog`. The landing page lives in `src/landing`: `page.ts`
places its mobs as the page scrolls, and `src/scenes/modelStage.ts` draws them with
`@salplabs/model-viewer`.
Without WebGL or with reduced motion it reads as plain sections with stills.
The docs search is a SolidJS v2 island built from `@salplabs/ui`; its icons are
subset at build time (`solid-astro/siteIcons.mjs`). Link previews are drawn at build
time from each page's title (`src/lib/ogCard.ts`, served from `/og`). The heroes
and diagrams of the root README and `packages/actions` come from
`scripts/draw-readme-art.mjs`; change their text there and run `pnpm -C apps/site art`.
After changing a screenshot that a README shows too, run `pnpm -C apps/site art screenshots`
for its copy with rounded corners. The
site pins the workspace Vite+ catalog so islands share the IDE Vite core; Astro
still owns `dev`/`build`/`check`. The Vite IDE in `apps/ide` is a separate build with
its own deployment at `edit.salp.app`; links to it come from `src/lib/siteLinks.ts`.

```sh
pnpm dev:site                 # http://localhost:3001
pnpm build:site               # apps/site/dist
pnpm -C apps/site typecheck
pnpm -C apps/site test
pnpm -C apps/site lint        # Solid islands + helpers via Vite+
```

`content/docs` is the maintained public documentation source. Legacy user
reference paths under the repository's `docs/` are short links to these pages;
edit the content page once. In a page's front matter, `title` is its short
name in the sidebar and search, and `headline` is its heading, browser title and
link preview, worded the way people search. Internal architecture, performance evidence and
integration guides stay under `docs/`.

The static build writes pages as `x.html` so `/docs/x` matches its canonical address.
See [web deployment](../../docs/web-deployment.md) for Cloudflare builds and previews.

## Blog

Each folder in `content/blog` is one post at `/blog/<folder>`: `index.mdx` and its
pictures. `src/content.config.ts` describes the front matter. `cover` and
`<BlogFigure src="shot.webp" alt="…" caption="…" />` name a file
from the post's folder, or one that posts share in `src/assets/blog`. A cover is 16:9 and
is also the link preview; without one the preview is drawn from the headline. Posts with
`draft: true` show up in `astro dev` only. The covers of the alpha launch come from
`scripts/draw-launch-art.mjs`; run `pnpm -C apps/site art:launch` after changing them.

## Guides

Each folder in `content/guides` is one guide:

| File           | What it holds                                                                                        |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `index.mdx`    | The text, with `<Scene>`, `<Step>` and `<PackFile>`                                                  |
| `scene.json`   | How the model changes as the reader scrolls; `at` counts steps, not pixels (`src/scenes/schema.ts`)  |
| `pack/`        | The finished add-on, a Salp project. `/downloads/<download>.mcaddon` is zipped from it               |
| `*.webp`       | One still per step, for readers without WebGL or with reduced motion                                 |
| `preview.webp` | A short loop for the guide's card on `/guides`; `preview-still.webp` replaces it with reduced motion |

`<PackFile>` shows lines of the real pack and fails the build when they are gone, so
a guide cannot drift from its download. Run `salp check` in `pack/` after changing it.
Only use our own models and textures, never Minecraft's.
