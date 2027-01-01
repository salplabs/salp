# Salp website and public documentation

An Astro app with the landing page (`/`), the docs (`/docs`), guides (`/guides`) and the blog (`/blog`). The app at `edit.salp.app` is built and deployed on its own.

```sh
pnpm dev:site                 # http://localhost:3001
pnpm build:site               # apps/site/dist
pnpm -C apps/site typecheck
pnpm -C apps/site test
pnpm exec vp check apps/site  # format and lint
```

- **Docs:** `content/docs` is the only place for user docs. In the front matter, `title` is the short name in the sidebar, and `headline` is the heading and the title for search engines, worded the way people search.
- **Landing page:** `src/landing/page.ts` moves the mobs while the page scrolls, and `src/scenes/modelStage.ts` draws them. Without WebGL or with reduced motion, the page shows pictures instead.
- **Link previews** are drawn from each page's title (`src/lib/ogCard.ts`).
- **Pictures in READMEs:** `scripts/draw-readme-art.mjs` draws the heroes and diagrams. Change their text there and run `pnpm -C apps/site art`. After you change a screenshot that a README shows too, run `pnpm -C apps/site art screenshots`.
- **Links to the app** come from `src/lib/siteLinks.ts`.

[Web deployment](../../docs/web-deployment.md) explains previews and production.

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
