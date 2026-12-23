# Release

GitHub Actions publishes this plugin to npm when a GitHub Release is published.
The release tag, `package.json`, `package-lock.json`, `openclaw.plugin.json`, and
`ooda.plugin.json` must all contain the same version (verified by `npm run release:check`).
Stable releases use npm's `latest` tag; GitHub prereleases use `next`.

## Trusted publisher

npm trusted publishing is configured with:

- GitHub organization: `unblocklabs-ai`
- repository: `unblock-memory`
- workflow: `release.yml`
- allowed action: `npm publish`

Manage this configuration through the package settings on npm. The npm 11.13
`npm trust` command cannot select the required allowed action and the registry
rejects it with `E400`. Do not add an `NPM_TOKEN` GitHub secret; trusted
publishing gives workflow runs short-lived credentials through OIDC.

## Publish a release

Never hand-edit version fields across manifests — use the release script so all
five version fields (`package.json`, `package-lock.json` x2, `openclaw.plugin.json`,
and `ooda.plugin.json`) plus `dist/` stay in lockstep:

```bash
npm run release -- patch          # or minor / major / X.Y.Z (supports --dry-run, --no-tag, --no-commit)
```

The script also checks whether the `@unblocklabs/qmd` pin in `package.json` is behind
the sibling `../qmd` checkout or npm `latest`, runs `npm run preflight` (including
`release:check` and `dist:check`), commits, and creates the annotated `vX.Y.Z` tag.

Then push and create the GitHub Release:

```bash
git push origin main refs/tags/vX.Y.Z
gh release create vX.Y.Z --verify-tag --generate-notes --title vX.Y.Z
```

Publishing the GitHub Release runs `.github/workflows/release.yml`, which:

- checks out the exact release tag;
- verifies the release commit belongs to `main`;
- verifies the tag and package versions match;
- runs the full plugin preflight; and
- publishes the package to npm with provenance.
