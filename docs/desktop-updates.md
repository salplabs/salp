# Desktop updates

The desktop app and `salp upgrade` look for new versions in the file `latest.json` of a GitHub release.

## Update channels

| Channel | Tag | Where `latest.json` is |
| --- | --- | --- |
| Stable | `v1.2.3` | The latest release |
| Beta | `v1.2.3-alpha.1`, `v1.2.3-beta.1`, `v1.2.3-rc.1` | The release `channel-beta` |
| Nightly | `v1.2.3-nightly.<date>` | The release `channel-nightly` |

Beta users also get newer stable releases. Nightly users get newer beta and stable releases too. Keep both channel releases, which hold only the manifest.

The app and the CLI follow the channel of the installed version until someone picks another one.

- **Beta:** set a version such as `0.3.0-alpha.1` or `0.3.0-beta.1` and push the tag.
- **Nightly:** `.github/workflows/nightly.yml` builds one and keeps the last seven. [Nightlies](cli-release.md#nightlies) lists what else it publishes.

### Downgrades

Someone on a beta who switches to stable has a version that is too new. Salp doesn't go back on its own, because an older version may not open newer projects. The app offers it in **Settings → Updates**, and the CLI needs `salp upgrade --stable --downgrade`. **Settings → Updates → Advanced** installs any published version.

## Signing

The app only installs updates signed with our key. The private key is `TAURI_SIGNING_PRIVATE_KEY` in the GitHub environment `Build App`. The public key is in `apps/desktop/src-tauri/tauri.conf.json`.

> [!CAUTION]
> Keep a backup of the private key offline. Without it, installed apps can never update again.

The signature also names the version (`requireSignedVersion`), so nobody can pass off an older release as a new one. `tauri build` adds it. If you sign a bundle by hand, use `tauri signer sign --app-version <version>`, or the app refuses the update.

To change the key, publish a release that contains the new public key but is signed with the old private key. Use the new key only after that.

macOS builds are also signed and notarized if the `APPLE_*` secrets are set.

## Try an update

1. Create a test key with `pnpm -C apps/desktop exec tauri signer generate`, and put its public key in `tauri.conf.json`.
2. Before building the older app, point `RELEASES` in `apps/desktop/src-tauri/src/updater.rs` at a test HTTPS server. Build and install the app.
3. Set a newer [release version](cli-release.md#release). Build and sign the new app with the same test key. This example targets Apple Silicon.

   ```sh
   TAURI_SIGNING_PRIVATE_KEY="$(cat <key file>)" \
     node .github/scripts/package-desktop.mjs --platform darwin-aarch64
   ```

4. Run `node .github/scripts/release.mjs updater-manifest --tag v<version>` with the newer version. In `dist/latest.json`, replace the GitHub asset URL with the HTTPS URL of the signed bundle on the test server. Serve the manifest at `<RELEASES>/latest/download/latest.json` and check for stable updates in the older app.

Don't commit the test key or the changed address.
