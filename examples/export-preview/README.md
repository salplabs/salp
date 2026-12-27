# Disposable Minecraft export preview

The disabled `salp-build.yml` workflow in `.github/disabled-workflows` runs `salp ci` on this small project
(see `docs/export-previews.md`). Its `ci` profile makes an add-on, a world and a
world template. Its UUIDs are authored fixture IDs; pull request builds get
their channel's UUIDs and increasing versions.

The companion `salp-preview.yml` updates one pull request comment with the
downloads. Both workflows are disabled here. This example opts into GitHub
pre-releases. The [default setup](../../docs/export-previews.md) links to
workflow artifacts and requires testers to sign in to GitHub.

The `test` world is a canonical Salp-generated Superflat world with cheats
enabled. Import a bundle, activate its behavior/resource packs, and run
`/function salp_export_qa` in a disposable world. The function prints build A
and places a red-textured dirt block at 0,64,0. Change both function text and
texture to test a new build. World exports create fresh test worlds.

These source files and automated archive checks do not constitute a real
Minecraft import/activation result. Record the Bedrock version, device,
imported versions, activation evidence and Mac transfer method separately.
