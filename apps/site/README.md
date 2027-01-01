# Salp website and public documentation

An Astro app with the landing page (`/`), docs (`/docs`), guides (`/guides`) and blog (`/blog`). The IDE at `edit.salp.app` is built and deployed separately.

```sh
pnpm dev:site                 # http://localhost:3001
pnpm build:site               # apps/site/dist
pnpm -C apps/site typecheck
pnpm -C apps/site test
pnpm exec vp check apps/site  # format and lint
```

- **Docs:** user docs are in `content/docs`. In the front matter, `title` is the name in the sidebar, and `headline` the page heading and search title.
- **Landing page:** `src/landing/page.ts` animates the mobs on scroll, and `src/scenes/modelStage.ts` renders them. Without WebGL or with reduced motion, the page shows images.
- **Link previews** are generated from the page title (`src/lib/ogCard.ts`).
- **README images:** `scripts/draw-readme-art.mjs` generates the heroes and diagrams. Change their text there and run `pnpm -C apps/site art`. After changing a screenshot that a README uses, run `pnpm -C apps/site art screenshots`.
- **Links to the app** come from `src/lib/siteLinks.ts`.

See [web deployment](../../docs/web-deployment.md) for previews and production.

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
