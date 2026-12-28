# Releasing

Releases publish `@dndr/n8n-nodes-stagehand` to npm through the **Publish to npm** GitHub Actions workflow. The workflow uses npm Trusted Publishing with GitHub OIDC and does not use an npm token stored in GitHub.

## One-time npm setup

In npmjs.com, open the `@dndr/n8n-nodes-stagehand` package settings and add a GitHub Actions Trusted Publisher with these values:

- **Organization or user**: `reyn-time`
- **Repository**: `n8n-nodes-stagehand`
- **Workflow filename**: `publish.yml`
- **Environment name**: leave blank
- **Allowed action**: enable direct `npm publish`

The person configuring this must have permission to manage the package's publishing settings. The package's `repository.url` must continue to point to `https://github.com/reyn-time/n8n-nodes-stagehand.git`.

Configure the trusted publisher shortly before the first automated release. npm may expire a new trusted publisher configuration if it has not completed a successful publish within 48 hours. A successful publish validates the configuration.

## Publish a release

1. Update `version` in `package.json` and `package-lock.json` to the new semantic version, such as `1.8.1`.
2. Commit and push the version change to `master`.
3. Create a GitHub Release using the matching `v` tag, such as `v1.8.1`, and publish the release.
4. The workflow runs formatting, lint, typecheck, tests, and build. It checks that the release tag matches the package version and that the package name is `@dndr/n8n-nodes-stagehand`, then publishes publicly to npm.
5. Verify the workflow succeeds and the new version appears on npm with provenance.

The workflow fails before publishing if the tag does not match the package version. npm rejects attempts to publish a version that already exists.
