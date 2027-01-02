# Deploy the Salp web apps

Use the [Void CLI](https://void.cloud/guide/deployment) from the workspace with Salp's own Cloudflare account. Each package has its own `void.config.ts`. Deploy only the apps that changed.

The newest stable [release](cli-release.md#what-a-release-updates) deploys all but the nightly app. Until the first stable release, the newest alpha, beta or release candidate does too. Use the steps below for the first deployment, for previews and for changes between releases.

| Worker           | Intended host    | Build locally                                                 | Output                        |
| ---------------- | ---------------- | ------------------------------------------------------------- | ----------------------------- |
| salp-site        | salp.app         | `pnpm -C apps/site build:cloudflare`                          | `apps/site/dist`              |
| salp-ide         | edit.salp.app    | `pnpm build:ide`                                              | `apps/ide/dist`               |
| salp-ide-nightly | nightly.salp.app | `pnpm build:ide`, then deploy with `SALP_WEB_CHANNEL=nightly` | `apps/ide/dist`               |
| salp-preview     | preview.salp.app | `pnpm -C packages/actions build:phone`                        | `packages/actions/phone/dist` |

The site includes the docs, guides, blog and Overbite demo. The phone host serves only the QR page and its assets. Asset comparisons for individual pull requests stay in GitHub artifacts.

## Prepare

Follow the [development setup](../CONTRIBUTING.md) for Node, pnpm and Rust. Run commands from the repository root in a trusted checkout. The builds above work without Cloudflare credentials. Cloudflare [limits each static asset to 25 MiB](https://developers.cloudflare.com/workers/platform/limits/#static-assets) before HTTP compression. The IDE build checks its files against that. It writes the workspace engine as one `.wasm.gz` file, which the app unpacks itself. Serve it as an ordinary binary file, without a `Content-Encoding: gzip` header. Desktop and npm builds keep the raw module.

Sign in locally and pin the account ID from the Cloudflare dashboard in your shell. Keep credentials out of the repository.

```sh
pnpm install --frozen-lockfile
pnpm exec void cloudflare login
export CLOUDFLARE_ACCOUNT_ID='<Salp account ID>'
pnpm exec void cloudflare status
```

## Preview on Cloudflare

Void needs an existing production deployment for each Worker. For a new Worker, follow the [production steps](#production) once with a trusted build before attaching the custom domain. The initial deployment can be public on workers.dev.

For a custom-domain-only Worker with preview URLs disabled, set `cloudflare.preview_urls` to `true` in its `void.config.ts` and deploy production once. This also enables URLs for production versions. Leave it disabled if that would expose a restricted site.

These commands create named previews on each Worker without switching production traffic. Choose a unique lowercase name in place of `web-check`. Treat preview URLs as public. Stop if Void proposes taking over an unrelated Worker.

```sh
pnpm -C apps/site deploy:cloudflare --preview web-check
pnpm -C apps/ide deploy:cloudflare --preview web-check
pnpm -C packages/actions deploy:cloudflare --preview web-check
```

Check the URLs Void prints.

- **Site:** open `/docs/cli/ci` and `/overbite`, check that the demo QR points to the preview host, download the demo and check that an unknown path returns 404.
- **IDE:** open a project, refresh a deep link and run a build. Check that the browser loads the WebAssembly and Bedrock data files.
- **Phone:** open `/phone` with a sample fragment from a public test build. Check for HTTP 200 without a redirect, scan the QR code and verify the GitHub destination. Keep analytics and script injection off this host. Scripts can read the fragment even though the browser omits it from HTTP requests.

Remove each test deployment from its package directory when finished. For example, run `pnpm -C apps/site exec void project preview delete web-check --platform cloudflare` for the site.

## Production

Deploy the site from a commit whose version is the newest published stable release, or the newest prerelease until there is a stable one. Its download links contain the version of the checkout. Other versions offer the wrong release or lead to files that don't exist yet.

Confirm the account and Worker names. Omitting `--preview` updates production immediately for any hosts already connected to those Workers.

```sh
pnpm -C apps/site deploy:cloudflare
pnpm -C apps/ide deploy:cloudflare
pnpm -C packages/actions deploy:cloudflare
```

The domain of each Worker is in its `void.config.ts`, and a deployment connects it. Cloudflare refuses a domain that already has an address record, so delete that one first. `workers.dev` addresses are off. A redirect rule of the zone sends `www.salp.app` to `salp.app`.

For a new domain, sign in with `void cloudflare login` and deploy once yourself. The token in CI may only change Workers, not their domains.

To roll back an update, restore the previous working version under the Worker's **Deployments** tab.

## How browsers update the IDE

Each build of the IDE is a version with its own service worker, `sw.js`. `apps/ide/build/webVersion.ts` lists the files in it, and `apps/ide/app/boot/host/web/serviceWorker.js` stores them.

- The first visit downloads the whole app in the background, including the engines. From then on it opens from storage and works offline.
- After a deployment, the app still opens in the stored version and downloads the changed files in the background. The next time it opens or reloads, it uses the new version. A notification offers to reload. Pages that stay open check every hour.
- Open tabs keep their version, also when another tab already has the next one. Files of an old version are removed once no tab uses it.
- If a download fails, the stored version stays. The next attempt continues where it stopped.

A rollback reaches users the same way, so they can need two visits to get rid of a broken version. Don't rename `sw.js`, or installed copies stop updating.
