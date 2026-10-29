# Desktop releases

This uses the same release pattern as Shader: annotated version tag → draft release → signed updater builds → verify `latest.json` → publish. Targets are macOS Apple Silicon, macOS Intel, and Windows x64. macOS bundles are ad-hoc signed; Apple notarization and Windows Authenticode are separate from updater signature verification.

## One-time setup

Generate an application-specific updater key with `npx tauri signer generate -w /secure/location/wacc.key`. Keep the private key outside this repository and back it up. Configure GitHub Actions:

- Secret `TAURI_SIGNING_PRIVATE_KEY`: private key contents.
- Secret `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its password, if set.
- Repository variable `TAURI_UPDATER_PUBLIC_KEY`: matching public key contents.

The release job embeds the public key before building. The checked-in configuration contains only the public verification key; the private signing key remains outside the repository. Development builds do not install updates. Never change the signing key after shipping without a key-migration release.

## Cut a release

Commit the current work, then run:

```sh
npm run release -- patch --notes 'Describe the changes users will see.'
# Review the release commit and annotated tag, then:
git push origin HEAD v1.0.4
```

`npm run release -- minor`, `major`, or an explicit version also work. `--dry-run` previews a release. `node scripts/release.mjs --check v1.0.3` verifies package and Rust versions match the tag. The script updates both lockfiles and creates a local commit/tag; it does not push.

The workflow refuses missing signing configuration, mismatched versions, and replacing an already published release. Uploads run serially so all three platform entries survive merging `latest.json`. A failed build leaves the release as a draft. The workflow can be rerun with an existing tag to recover. Prerelease tags publish as prereleases and do not replace the stable latest endpoint.

Preview CI builds remain unsigned and disable updater artifacts. For a local unsigned installer, use Tauri's config override:

```sh
npx tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}' --bundles app
```

Release apps check on launch and offer **Command Center → Check for Updates…**. Download progress and release notes appear in a bundled native window. Installation is explicit, verifies the update signature, stops the backend after download, and restarts the app.

The source repository remains private. Installers and the signed updater manifest are distributed publicly from `crownemmanuel/whatapp-command-center-downloads`. The app checks that public repository, so end users do not need GitHub credentials.

For fully automatic public publication, add source-repository secret `DOWNLOADS_RELEASE_TOKEN`: a fine-grained GitHub token with Contents read/write permission only on `whatapp-command-center-downloads`. The final workflow job copies only installer assets and signatures and rewrites the updater download URLs. It never copies source files or user credentials. The source repository's own `GITHUB_TOKEN` remains responsible for private build assets.

Without that dedicated token, build/sign/source publication still complete, and the workflow prints a notice. Publish the public downloads using your local GitHub login:

```sh
npm run publish:downloads -- v1.0.6
```

Published downloads are immutable; rerunning the publisher resumes drafts or reports an already published release. Do not store a broad personal GitHub token in Actions merely to enable public downloads.
