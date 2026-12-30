# BuildSpace

[![GitHub Actions](https://img.shields.io/badge/GitHub%20Actions-2088FF?logo=github-actions&logoColor=white)](https://github.com/features/actions)
[![Rust](https://img.shields.io/badge/Rust-000000?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![NPM](https://img.shields.io/badge/NPM-CB3837?logo=npm&logoColor=white)](https://www.npmjs.com/)
[![Crates.io](https://img.shields.io/badge/Crates.io-FFC832?logo=rust&logoColor=black)](https://crates.io/)

**Reusable GitHub Actions blocks and workflows for fast shipping teams**

BuildSpace gives you three layers of CI/CD automation:

- **Workflows**: plug-and-play release pipelines. Point a workflow at your repo, provide a few secrets, and you're done. Most teams only need this.
- **Blocks**: compatibility recipes that combine setup, builds, packaging, and publication. Their existing inputs and output names remain available.
- **Primitives**: single-operation actions with no release policy or toolchain setup. Use them to compose a pipeline without adopting a block's other behavior.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Prerequisites](#prerequisites)
- [Primitives](#primitives)
- [Workflows](#workflows)
  - [Immutable Image Publisher](#immutable-image-publisher)
  - [PR Image Publisher](#pr-image-publisher)
  - [Package Stage and Promote](#package-stage-and-promote)
  - [Rust Service Release](#rust-service-release)
  - [TypeScript Service Release](#typescript-service-release)
  - [TypeScript Monorepo Release](#typescript-monorepo-release)
  - [Go Binary Release](#go-binary-release)
  - [Swift Stage and Promote](#swift-stage-and-promote)
  - [Swift Release](#swift-release)
  - [Package Release](#package-release)
  - [Package PR Build](#package-pr-build)
  - [Swift Package PR Build](#swift-package-pr-build)
  - [Check README](#check-readme)
  - [Update Documentation](#update-documentation)
  - [Update Skills](#update-skills)
  - [Blocks (Composite Actions)](#blocks-composite-actions)
  - [check-pr-label](#check-pr-label)
  - [check-readme](#check-readme-1)
  - [validate-image-source](#validate-image-source)
  - [generate-release-info](#generate-release-info)
  - [determine-publish-version](#determine-publish-version)
  - [create-github-release](#create-github-release)
  - [detect-changed-packages](#detect-changed-packages)
  - [bump-npm-version](#bump-npm-version)
  - [bump-monorepo-versions](#bump-monorepo-versions)
  - [publish-github-packages](#publish-github-packages)
  - [publish-npm-packages](#publish-npm-packages)
  - [rust-build](#rust-build)
  - [typescript-install](#typescript-install)
  - [typescript-build](#typescript-build)
  - [sync-crates-version](#sync-crates-version)
  - [update-tap](#update-tap)
  - [publish-crates](#publish-crates)
  - [publish-npm](#publish-npm)
  - [publish-github-package](#publish-github-package)
  - [comment-on-pr](#comment-on-pr)
  - [report-failure](#report-failure)
  - [update-docs](#update-docs)
  - [update-skills](#update-skills-1)
- [Architecture](#architecture)
- [Contributing](#contributing)
- [License](#license)

---

## Quick Start

### Which workflow do I need?

| I have a... | Use this workflow | Trigger |
|---|---|---|
| Container image for Kargo promotion | [`publish-image`](#immutable-image-publisher) | Push to main or a protected hotfix branch, after CI |
| Container image of each PR commit, for a pre-merge test environment | [`publish-pr-image`](#pr-image-publisher) | Every PR commit |
| Internal npm package on GitHub Packages, with any internal Rust crates built beside it | [`package-stage` + `package-promote`](#package-stage-and-promote) | Push to main; promotion in the same run ([publishing on merge](#publishing-on-merge)), or by dispatch and approval |
| Public npm package on npmjs, staged and promoted the same way | [`package-stage` + `package-promote`](#package-stage-and-promote) with `registry: https://registry.npmjs.org` | Push to main; promotion by dispatch and approval |
| Swift macOS `.pkg`, staged on staging Macs and promoted to production and Jamf | [`swift-stage` + `swift-promote`](#swift-stage-and-promote) | Push to main; promotion by dispatch and approval |
| SwiftPM library, released by tags | [`swift-stage` + `swift-promote`](#swift-stage-and-promote) with `kind: library` | Push to main; promotion by dispatch and approval |
| Payload macOS `.pkg` with a `payload-path` (no binary), promoted to production and Jamf | [`swift-stage` + `swift-promote`](#swift-stage-and-promote) with `kind: payload` | Push to main; promotion by dispatch and approval |
| macOS `.pkg` PR build (no binary) | [`pkg-release-pr`](#package-pr-build) | Every PR commit |
| Swift macOS `.pkg` (PR build previews) | [`swift-pkg-pr`](#swift-package-pr-build) | Every PR commit |
| Any project — check if README is current | [`check-readme`](#check-readme) | Every PR |
| Any project — update skills docs on release | [`update-skills`](#update-skills) | Release (via caller) |

### Stage first, then promote

For packages, follow [Package Stage and Promote](#package-stage-and-promote),
including its pack-script contract. For Swift executables and libraries, follow
[Swift Stage and Promote](#swift-stage-and-promote). Each guide has the staging
and promotion callers, required permissions, and approval configuration.

Merge to `main` to stage a build. Promote that stored build after approval;
neither step uses a PR release label or an AI API key. The production candidate
is prepared during staging, so promotion does not rebuild it. An internal
package can instead promote right after staging, in the same run: see
[Publishing on merge](#publishing-on-merge).

### Existing direct-release callers

The workflows below remain available for compatibility. They still use their
existing label rules; do not remove a caller's labels before migrating its
release path. The [rule and caller inventory](docs/release-label-compatibility.md)
tracks the remaining consumers and removal conditions.

| Existing release path | Compatibility reference |
|---|---|
| Rust binaries and crates.io publishing | [Rust Service Release](#rust-service-release) |
| Single TypeScript / JavaScript package | [TypeScript Service Release](#typescript-service-release) |
| Independently versioned TypeScript packages | [TypeScript Monorepo Release](#typescript-monorepo-release) |
| Go binaries | [Go Binary Release](#go-binary-release) |
| Swift macOS `.pkg` direct release | [Swift Release](#swift-release) |
| Payload/scripts-only macOS `.pkg` | [Package Release](#package-release) |
| GitHub-only releases and Makefile dylibs | [Compatibility rules](docs/release-label-compatibility.md#workflow-rules) |

Package stage/promote does not replace standalone Go/Rust binary releases or
crates.io publishing. Swift stage/promote does not build Makefile dylibs; it
packages installers with `kind: payload` and a required `payload-path`. Callers
without a replacement keep their compatibility workflow until one exists.

### README Update-To-Date Check

Add to any repo's `.github/workflows/ci.yaml`:

```yaml
name: CI

on:
  pull_request:

jobs:
  check-readme:
    uses: photon-hq/buildspace/.github/workflows/check-readme.yaml@main
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

This check runs on pull requests independently of release or promotion.

### Pinning BuildSpace

Examples using `@main` pick up every BuildSpace change the moment it merges.
Pin a reviewed commit of `main` instead, as the stage and promote examples do:

```yaml
uses: photon-hq/buildspace/.github/workflows/package-stage.yml@<reviewed-commit-sha>
```

Get the current commit with `git ls-remote https://github.com/photon-hq/buildspace refs/heads/main`. Moving the pin is a pull request in your repository, so each BuildSpace change is reviewed there, and a stage workflow's dry run tests it, before it ships. BuildSpace has no releases or tags of its own: merging to `main` is the release. The old `v1.x` tags and releases were deleted, so a reference to one no longer resolves; pin a commit instead.

Legacy direct-release wrappers still reference nested blocks at `@main`.
Pinning only a legacy wrapper does not freeze those dependencies; keep the
compatibility blocks available until their consumers migrate.

---

## Prerequisites

### Required Secrets

Package and Swift stage/promote workflows do not use AI API keys. AI checks and
legacy direct-release workflows use `OPENAI_API_KEY`; `update-docs` and
`update-skills` use `ANTHROPIC_API_KEY`. Add only the secrets your workflow needs:

| Secret | Needed for | Where to get it |
|--------|-----------|-----------------|
| `OPENAI_API_KEY` | AI checks and legacy direct-release workflows | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) |
| `ANTHROPIC_API_KEY` | Update Documentation, Update Skills | [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys) |
| `NPM_TOKEN` | Legacy token-based npm publishing; modern npm stage/promote uses trusted publishing | [npmjs.com/settings/tokens](https://www.npmjs.com/settings/tokens) |
| `CARGO_REGISTRY_TOKEN` | Legacy crates.io publishing | [crates.io/settings/tokens](https://crates.io/settings/tokens) |
| `APP_ID` | Update Documentation and Update Skills (required), release workflows (optional, for protected branches) | GitHub App settings |
| `APP_PRIVATE_KEY` | Update Documentation and Update Skills (required), release workflows (optional, for protected branches) | GitHub App settings |

Add these in your repository's **Settings > Secrets and variables > Actions**, or configure organization secrets with access granted to the calling repository. Pass the required secrets explicitly. GitHub supports [secret inheritance](https://docs.github.com/en/actions/how-tos/sharing-automations/reuse-workflows#passing-inputs-and-secrets-to-a-reusable-workflow) only when the caller and reusable workflow are within the same organization or enterprise. Callers outside that boundary must use explicit secret mappings, as shown below.

GitHub Packages publishing does not need another stored secret. It uses the caller repository's short-lived `GITHUB_TOKEN`; grant the reusable-workflow job `packages: write` when `publish-github-packages` is enabled.

### Release policy

For stage/promote callers, `main` is staging. Production receives an approved
staging build's stored candidate. The `release` and `prerelease` PR labels are
not required or consulted by these workflows.

Label authorization remains only in the [compatibility rules](docs/release-label-compatibility.md).
Those rules differ between workflows and must stay intact for their remaining
callers. Do not remove GitHub prerelease metadata, registry channels, or
production-dependency checks when removing an unused PR label.

### Permissions

Workflows that create releases or push commits need `contents: write`.
Modern version calculation reads PR titles and descriptions and needs
`pull-requests: read`; legacy label inspection also needs it. Workflows that
post comments need `pull-requests: write`. GitHub Packages publishing needs
`packages: write`. Each workflow section below lists its required permissions.

---

## Workflows

Ready-to-use release pipelines. Each workflow composes the lower-level [blocks](#blocks-composite-actions) internally - you don't need to know about individual blocks unless you're building a custom pipeline.

---

### Immutable Image Publisher

`.github/workflows/publish-image.yml` builds and attests the caller's exact commit
once, or reuses an existing image after verifying its original attestation.
Promoting to another environment does not call this workflow.

Call it as a job **after required source CI**, pinned to a reviewed commit:

```yaml
publish:
  needs: [test]
  uses: photon-hq/buildspace/.github/workflows/publish-image.yml@<reviewed-commit-sha>
  permissions:
    contents: read
    packages: read
    attestations: write
    id-token: write
  with:
    image: example-service
    tag: main-${{ github.sha }}
    dockerfile: Dockerfile
    aws-role: arn:aws:iam::<account>:role/<service-publish-role>
  secrets:
    build-secrets: |
      NODE_AUTH_TOKEN=${{ github.token }}
```

- ECR must enforce immutability for `main-*` and `hotfix-*` tags. Photon's
  existing Terraform uses `IMMUTABLE_WITH_EXCLUSION` with only the exact floating
  `main` tag excluded; never widen that exception to `main*` or `hotfix-*`.
  This registry setting prevents another writer from replacing a tag between
  the lookup and push. Provision it before adopting the publisher.
- Source repositories own tests, hotfix branch/review policy and production
  dependency checks. Main/hotfix tags must identify the exact event commit.
- Optional inputs configure context, platform, runner, environment, region and
  uncached build stages. All other behavior is shared. A matrix can call it for
  several independent images.
- `build-args` adds non-secret build arguments. `GIT_SHA` is always the event
  commit and cannot be replaced.
- `submodules` is passed to the checkout, for a repository whose image source
  lives in a pinned submodule.
- For submodules in private repositories of the same owner, also set
  `submodule-repositories` and pass `app-id` and `app-private-key`. The job
  token reads only the calling repository, so the checkout then uses a GitHub
  App token limited to reading the calling repository and the listed ones. The
  App must be installed on all of them. The token is not persisted in the
  checkout and is not passed to `prepare` or to the build.
- `prepare` runs a script from the caller in the checkout, for a build context
  the repository generates (for example a patched copy of a submodule). It is
  trusted code from the caller's reviewed commit, in the same sense as the
  Dockerfile, and is not a sandbox. It runs before AWS credentials are
  configured, with the job token and the OIDC request credentials cleared.
- Every image carries `org.opencontainers.image.created`, as a label and as a
  manifest annotation, set to the committer time of the event commit, in UTC.
  Without it the image inherits the label of its base image, or falls back to
  the build time of its newest layer, which a fully cached build shares with the
  previous image. A pipeline that orders images by creation time then follows
  source order, and a rerun of an older commit does not become the newest image.
  Kargo needs the annotation: since 1.12 it uses the later of the label and the
  build time, but takes an annotation as is.
- The image is pushed by digest, attested, and only then tagged. A tag therefore
  never exists without its attestation: a pipeline that discovers images by tag
  cannot pick up an unattested one, and a run that failed to attest leaves
  nothing for the next attempt to trip over. The tag is added by putting the
  same manifest bytes back with the expected digest, so the registry refuses a
  tag for any other manifest. The publishing role needs `ecr:BatchGetImage` as
  well as `ecr:PutImage`.
- The attestation is also pushed to the registry as an OCI 1.1 referrer of the
  image digest, so an admission controller can verify provenance from the
  registry alone, without calling GitHub. Registries that honour OCI subjects
  keep a referrer while its image exists (Amazon ECR exempts referrers from
  lifecycle rules until their subject is deleted). The publishing role pushes
  it with the same layer and manifest permissions it uses for the image.
- The caller's repository identity and configured environment remain the AWS
  OIDC subject. The reusable workflow becomes the attestation signer:
  `photon-hq/buildspace/.github/workflows/publish-image.yml`. Verifiers must check
  that signer plus the caller repository, source ref and source SHA.
- `legacy-signer-workflow` permits reuse of an existing image from a reviewed
  predecessor. It does not overwrite or re-attest the image. Missing attestations
  and ECR access errors fail the job.
- For private Git dependencies fetched during the build, set
  `app-token-repositories` and pass `app-id` and `app-private-key`. The workflow
  mints a GitHub App token limited to reading those repositories and mounts it
  as the BuildKit secret named by `app-token-secret` (default `github_token`).
  A token minted in the caller cannot be passed in: job outputs that contain a
  secret are dropped.
- Supply only the BuildKit secrets needed by the Dockerfile. The workflow returns
  `digest`; use the per-job result for matrix builds, not a combined matrix output.

Local validation: `actionlint .github/workflows/publish-image.yml` and `python3 -m unittest discover -s test`
(requires PyYAML 6.0.3).

---

### PR Image Publisher

`.github/workflows/publish-pr-image.yml` builds a PR's head commit and pushes it
as `dev-pr<N>-<commit>` (the first 7 hex digits), the tag a pre-merge test
environment runs for that PR (at Photon, photon-dev's sandbox deployer). Call it
on `pull_request`, one job per image:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened]

jobs:
  dev-image:
    uses: photon-hq/buildspace/.github/workflows/publish-pr-image.yml@<reviewed-commit-sha>
    permissions:
      contents: read
      packages: read
      attestations: write
      id-token: write
    with:
      image: example-service
      dockerfile: Dockerfile
      aws-role: arn:aws:iam::<account>:role/<service-publish-role>
    secrets:
      build-secrets: |
        NODE_AUTH_TOKEN=${{ github.token }}
```

- Inputs: `image`, `dockerfile`, `context`, `platform` (default `linux/arm64`),
  `runner` (default `blacksmith-4vcpu-ubuntu-2404-arm`), `environment` (default
  empty), `aws-role` (required), `aws-region`, `no-cache-filters`, `build-args`,
  `submodules`, `submodule-repositories`, `prepare`, `app-token-repositories`,
  `app-token-secret`, and secrets `build-secrets`, `app-id`, `app-private-key`,
  with the same meaning as in `publish-image`.
- Outputs: `tag` and `digest`, set only once the tag names an attested image.
  Use the per-job result for matrix builds, not a combined matrix output.
- The workflow names the tag; callers cannot. `image` must be a plain ECR
  repository name. It skips PRs from forks, which get no OIDC token, and PRs
  opened by bots.
- A new push cancels the build of the previous one. A rerun of a commit whose
  tag exists verifies the image's attestation and reuses it.
- Like `publish-image`, it pushes by digest, attests, and only then tags, and
  `GIT_SHA` and the revision label are always the head commit. It reads
  `publish-image`'s build cache for the image and writes none.
- The signer is `photon-hq/buildspace/.github/workflows/publish-pr-image.yml`,
  so verifiers that trust only `publish-image.yml` (Photon's staging and
  production) refuse PR images. On `pull_request` runs, provenance records
  `refs/pull/<N>/merge` and GitHub's merge commit, not the head commit, so a
  verifier checks the signer, the caller repository and that source ref, not
  `--source-digest`.
- The ECR repository must keep `dev-pr*` tags immutable (`IMMUTABLE`, or
  `IMMUTABLE_WITH_EXCLUSION` that does not exclude them), and `aws-role` needs
  the same ECR permissions as for `publish-image`.
- A Kargo Warehouse promotes a PR image only if its `allowTagsRegexes` lets
  `dev-pr*` through; Photon's accept only `main-*` and `hotfix-*`.
- A repository with several images calls this once per image on every PR
  commit; Photon's sandbox deployer moves to a commit only once every image of
  the repository has its tag.

Local validation: `actionlint .github/workflows/publish-pr-image.yml` and
`python3 -m unittest discover -s test -p 'test_publish_pr_image.py'`.

---

### Package Stage and Promote

`.github/workflows/package-stage.yml` and `.github/workflows/package-promote.yml` publish
private packages to GitHub Packages, or public packages to npmjs, the way `publish-image` and
Kargo ship images: every main commit is built and tested once, and production
receives exactly the files that staging tested. Internal Rust crates built from
the same commit are staged and promoted with them.

Each main push computes the build's version `X.Y.Z` from the pull requests merged
since the latest production release (see **Versions** below), then packs the
caller's production candidate `X.Y.Z` from the checkout. No `X.Y.Z-staging.*`
package is published to the registry, and the `staging` dist-tag is left
untouched. The packs are attested and attached to
a GitHub prerelease, `<repository>-staging-<staging version>`, with a
`release-manifest.json` holding their checksums and source commit. Promotion
publishes a build's stored candidates under `latest` after an environment
reviewer approves (or right after staging when [publishing on merge](#publishing-on-merge));
nothing is rebuilt.

```yaml
# .github/workflows/publish-staging.yml
name: Publish staging
on:
  push:
    branches: [main]
jobs:
  stage:
    uses: photon-hq/buildspace/.github/workflows/package-stage.yml@<reviewed-commit-sha>
    permissions:
      contents: write
      packages: read
      actions: read
      attestations: write
      id-token: write
      pull-requests: read
    with:
      ci-workflow: ci.yml
      verify: pnpm verify
      pack: pnpm release:pack
      paths: packages/adapter scripts/pack.mjs # optional: what counts toward the version
      crates: acme-adapter # optional: Rust crates released with the packages
```

```yaml
# .github/workflows/promote.yml
name: Promote to production
on:
  workflow_dispatch:
    inputs:
      staging-version:
        description: Staging build to promote; blank promotes the latest staging prerelease
        default: ''
jobs:
  promote:
    uses: photon-hq/buildspace/.github/workflows/package-promote.yml@<reviewed-commit-sha>
    permissions:
      contents: write
      packages: write
      actions: read
      attestations: read
      # id-token: write  # required when registry: https://registry.npmjs.org
    with:
      staging-version: ${{ inputs.staging-version }}
    secrets:
      APP_ID: ${{ secrets.APP_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
```

These were `npm-stage.yml` and `npm-promote.yml` before crates joined them. A caller
moving off the old names changes both `uses:` lines and pins in one commit; its
next main push stages a build that `package-promote.yml` can promote, since builds
signed by the old stage workflow can't be.

**Configure main-only staging before enabling staging publication.** A caller migration's first main push publishes to staging, so do not defer its setup until production promotion. Production's reviewers must be configured before promotion; they are not a prerequisite for retiring unused labels. The helper below configures both environments. With `gh`, `jq` and a repository administrator's `gh auth login`, run it once per repository without cloning BuildSpace:

```bash
script=$(gh api -H 'Accept: application/vnd.github.raw+json' 'repos/photon-hq/buildspace/contents/scripts/setup-release-environments.sh?ref=main') && bash -s -- photon-hq/your-repo <<<"$script"
```

The [setup script](scripts/setup-release-environments.sh) creates `production` and `staging`, both restricted to the `main` branch. Production requires a reviewer from the first CODEOWNERS file on `main` (`.github/`, root, then `docs/`); append `@username @org/team` to choose up to six instead. Reviewers must have at least read access to the repository. Private repositories need [GitHub Enterprise for required reviewers](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/review-deployments). Add `--dry-run` to preview API writes without changing GitHub. Each run replaces production's reviewer list with those arguments or CODEOWNERS. Reruns reuse existing `main` policies and keep wait timers, self-review and administrator-bypass settings; other custom branch/tag or protected-branch policies stop the script for manual review. If adding the `main` policy fails, a new environment keeps its empty custom branch policy, allowing no deployments; for an existing environment, the script attempts to restore its saved branch policy, including unrestricted access if that was its previous setting. Either failure exits with an error; the environment and its other applied settings remain. Environment setup needs administration access and cannot use a workflow's `GITHUB_TOKEN`.

To promote, run the promote workflow from `main` (Actions, or
`gh workflow run promote.yml -f staging-version=1.4.0-staging.123456789.1`). Its
first job shows what will be published, its version and the changes that version
was computed from, then the run waits for the `production` environment's
reviewers. After approval it publishes the candidates, creates the `vX.Y.Z` tag and Release on the
source commit, and moves `latest`.

- **The `pack` script** is the caller's. It runs once for the production
  candidate, with `RELEASE_CHANNEL` (`production`), `RELEASE_VERSION` (the
  build's `X.Y.Z`), `RELEASE_SUFFIX` (empty) and `PACK_DESTINATION`. It must
  write one `.tgz` per package to `PACK_DESTINATION`, each versioned
  `$RELEASE_VERSION`, and test what it packed. It must leave tracked files
  unchanged; the job fails otherwise. `verify` runs once before packing. Both
  run with `NODE_AUTH_TOKEN` able to read packages.
- **Another private registry.** When the lockfile also resolves packages from a
  registry other than GitHub Packages, pass a read-only token for it as the
  `INSTALL_TOKEN` secret and use it in `install`, for example
  `install: pnpm install --frozen-lockfile --config.//registry.example/:_authToken="$INSTALL_TOKEN"`.
  Only the install script sees it; `verify` and `pack` do not.
- **Build runner.** Set `runner` under `with` on the stage call to choose a
  Linux runner label for install, verify and pack, for example
  `runner: blacksmith-4vcpu-ubuntu-2404`. It defaults to `ubuntu-24.04`.
  Choose a runner that can safely execute pull request code as well as main
  builds. Only the read-only `build` job uses this label; versioning,
  commenting and publishing stay on GitHub-hosted runners.
- **npm-only repositories.** Set `setup-pnpm: false` and `install: npm ci`.
  Node supplies npm; the workflow skips pnpm's package-manager-field check.
  Existing callers still set up their pinned pnpm by default, and `bun-version`
  continues to select Bun in its place.
- **Several packages** from one repository are staged and promoted together, all
  at the build's version, so dependencies between them pin `$RELEASE_VERSION`.
  The publisher reads dependencies, optional dependencies and peer dependencies
  from each channel's verified tarballs. It publishes independent packages
  up to five at a time under temporary candidate tags. Five splits Spectrum's
  observed ten-adapter layer into two batches rather than ten simultaneous
  writes; it is a rollout limit, not an npm quota. Dependents wait until the registry
  serves the expected integrity for all their prerequisites. A failed package
  drains its in-flight batch and stops later batches and layers. This includes
  a final npm publish error such as `E429` or an HTTP 429 reading package
  metadata. No GitHub release or channel tag advances until every package is
  verified. Once the limit clears, rerun the failed publish job with the same
  artifact: it verifies versions already accepted and publishes the missing
  ones. A mismatched integrity blocks the retry. The build is named after `package` (default
  `@<owner>/<repository>`), which must be one of them.
  `tag-prefix` overrides the staging tag prefix.
- **Packages of one repository released separately** each get their own call
  to the stage workflow, in one run, with their own `package`, `tag-prefix`,
  `production-tag-prefix` and `artifact-name`, and their own promote workflow.
  A workflow that promotes several of them in one run, in dependency order,
  gives each promote call its own `artifact-name` as well. Give each its own
  `paths` too, usually the paths its push trigger filters on, so a change to one
  package, or to a service beside them, does not version the others.
- **A repository whose `vX.Y.Z` tags already name something else**, such as a
  service that has its own releases, sets `production-tag-prefix` to `<name>-v`
  in both workflows. Its packages are then released as `<name>-vX.Y.Z`, and
  promotion neither needs nor touches the `vX.Y.Z` tags. Use the same value in
  the stage and the promote caller: a build staged under one prefix is refused
  under another. Crates always use `vX.Y.Z`, so a build with `crates` cannot
  set a prefix.
- **Trust boundaries.** Only the build job runs caller code, and it can read but
  not write. A separate job attests the files and attaches them, after
  rebuilding every manifest claim (source commit, run, scope, versions, tags,
  order) from the files themselves and its own run. The staging
  job uses the `environment` input (default `staging`); restrict that
  environment to `main`. Promotion requires `main`, verifies each candidate's
  checksum and its attestation (signer `photon-hq/buildspace/.github/workflows/package-stage.yml`,
  the caller repository, `refs/heads/main` and the source commit), and refuses
  unless the `production` environment exists with required reviewers or the
  run is the caller's `trusted-actor` dispatching (below).
- **Promoting the build of a service image.** A repository that also ships an
  image passes `image-tag` (`main-<sha>`) in place of `staging-version`.
  Promotion then takes the newest build staged at that commit or an ancestor of
  it, which is the build the image was made with when only commits that change
  the packages are staged. It refuses when a stage run for a commit in between
  published nothing, so a failed or unfinished build is never skipped over. A
  `hotfix-<baseline>-<sha>` tag releases nothing: packages are staged from
  `main`.
- **Nothing to publish.** When every candidate is already published with the
  same contents and its production release exists, the run ends after the
  read-only job, without the environment. Identical packages keep the tag of
  the commit that first released them, so a later build with unchanged packages
  promotes cleanly.
- **A release controller as the approver.** `trusted-actor` names an actor whose
  own `workflow_dispatch` is the approval, for example the GitHub App a release
  controller dispatches with after a person promoted in it. GitHub states who
  dispatched a run and who started each attempt, so no input can claim either,
  and the actor must be both. Such a run skips the reviewer requirement and
  publishes without the environment; every other check still applies. A run
  anyone else dispatches, and any re-run by or of another actor's run, waits
  for the environment's reviewers as before. Set it only where that actor's dispatches are already
  gated by people, and keep its token scoped to the repository.
- **A public package on npmjs** sets `registry: https://registry.npmjs.org` and
  `package`, its scoped name such as `@acme/app` or its unscoped name such as
  `app`, in both callers, and grants `id-token: write` to both calls. A scoped
  name releases every package its `pack` script writes under that scope; an
  unscoped name releases only that package, so its `pack` script must write no
  other tarball, or the build fails. A build that mixes both kinds sets
  `package-selection` in both callers to its exact names and `@scope/` prefixes,
  such as `app @app/`; the selection must include `package`, which still names
  the build. Every exact name must be packed; a scope prefix may match any
  number of packages. The effective selection is recorded in the manifest and
  must match at promotion, ignoring order and duplicate entries. Older manifests
  without it retain the selection derived from their package and registry.
  Names that map to one release filename, such as `@app/core` and `app-core`,
  are rejected before collection writes any files. The promoted
  candidates are published through npm trusted publishing, with provenance and
  no token, by npm 11.21.1: trusted publishing manages dist-tags from npm 11.21.0.
  Configure each selected package's trusted publisher for the promotion caller
  shortly before its first promotion, for example `promote.yml` with environment
  `production`. Staging attaches the candidates to a GitHub prerelease and does
  not publish to npmjs, so no staging publisher is needed.
  [New publishers expire](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry)
  unless their first successful publish occurs within two days of creation;
  staging does not validate the separate promotion publisher. Delete and recreate
  an expired publisher before use; keep production approval requirements in place.
  Allow both `npm publish` and `npm dist-tag` on each publisher. Leave the
  environment off the promote publisher if a `trusted-actor` promotes, since its
  runs have none. npm scans a new version for a few minutes before it serves it,
  so each publish waits up to 30 minutes for the version to appear before it
  checks its integrity and moves a tag. The dependency rules below apply to the
  package's own scope, or to its `package-selection`, and a build staged for one
  registry is refused under the other.
- **A failed npm publish job can leave a published version.** If `npm dist-tag`
  reports `This trusted publisher cannot manage dist-tags`, a package maintainer
  must enable **Allow npm dist-tag** for that publisher. For every package in the
  manifest, check the registry's immutable version, integrity,
  `candidate-<run>-<attempt>` tag and channel tag. Check the stored candidate's
  manifest and attestation before choosing recovery.
  A candidate tag alone is not a successful staging release. Do not delete or
  republish the version, promote it to repair staging, or assume a rerun uses
  the same files and version.
- **A Bun repository** sets `bun-version` in the stage caller, which sets up Bun
  in place of pnpm, and its own `install`, such as `bun install --frozen-lockfile`.
- **Promotion refuses** a candidate that is not newer than `latest` or is already
  published with other contents, and one whose same-scope `dependencies` or
  `optionalDependencies` are not exact stable published versions (or packages
  promoted with it), or whose same-scope peer ranges no published stable
  version satisfies. Promote dependencies first.
- **Rust crates** named in `crates` are staged and promoted with the packages.
  Cargo fetches internal crates from Git, not a registry, so a crate's release is
  the build's tag: consumers pin the production tag and the crate's own exact
  version, as the release notes show, for example:
  ```toml
  acme-error = { version = "=0.1.0", git = "https://github.com/acme/error", tag = "v0.3.0" }
  ```
  Pin the staging tag to try a staging build. After `verify`, the build job runs
  `cargo package --locked --no-verify --exclude-lockfile` for each crate (Cargo
  1.87+, clean checkout); the `.crate` records its source commit and is attested
  and attached to both releases. Cargo reads a crate's version from its source at
  the tag, so the version stays the one in `Cargo.toml`; the build's bump says
  how far it must move. A crate whose packaged files changed since the latest
  production release must rise by at least the bump's level (a patch when no
  change counted), for example `0.4.0` after `0.3.2` for a minor bump; a major
  change raises a crate below 1.0.0 to its next minor. Staging
  fails before publishing anything when one does not, naming the version to
  set, and promotion checks again; a pull request can run the same check (see
  **Checking a pull request**). Promotion also refuses a crate whose normal or build
  dependencies from the owner's GitHub repositories, inherited ones included,
  are not pinned to a `vX.Y.Z` tag with an exact `=X.Y.Z` version. An npm package still names each release, and the job
  token reads only the calling repository, so a crate whose build fetches another
  private repository cannot be staged yet.
- **Versions.** A separate read-only job computes the build's version before
  any caller code runs; `package.json` versions are not read. It starts from the highest stable `<production-tag-prefix>X.Y.Z` tag and
  reads every first-parent commit on `main` since then that touches `paths`
  (default: the whole repository). Each commit counts once per merged pull
  request, by the pull request's title and description, whether it was squashed,
  merged or rebased; a commit pushed without one counts by its own message.
  - The largest change decides the bump, by
    [Conventional Commits](https://www.conventionalcommits.org): `type!:` or a
    `BREAKING CHANGE:` footer is major, `feat` minor, and anything else a patch,
    including a title that does not parse, which the run warns about. Below
    1.0.0 a major change raises the minor version, as `^0.x` ranges read it:
    from `v0.39.0`, a `feat!` stages `0.40.0`. `Release-As: 1.0.0` leaves 0.x.
  - Merges between promotions do not add up: from `v1.26.0`, a `fix` stages
    `1.26.1`, a later `feat` `1.27.0`, a later `docs` still `1.27.0`, and
    promoting that build makes `v1.27.0` the next starting point.
  - Only a commit that follows the latest release is released: a re-run of an
    older merge, after a newer one released, fails in the version job, and
    promotion refuses a build staged from such a commit, however high its
    version.
  - A `Release-As: X.Y.Z` line in a description raises the version to at least
    `X.Y.Z`, for an intended major or a line's first version; one at or below the
    latest release is ignored with a warning. A line with no release yet starts at
    `0.1.0`, and one with no change since its release keeps its version.
  - **A repository's own rule.** `level-check` names a script that the build
    job runs after `verify`. It writes the lowest release the build needs,
    `none`, `patch`, `minor` or `major`, to `$RELEASE_LEVEL_FILE`;
    `$RELEASE_FROM` names the latest production release tag, empty before the
    first. A contract package whose API check finds a changed declaration
    writes `major`, for example. The level can only raise the version the
    changes ask for, with the same rule below 1.0.0, and a higher `Release-As`
    still wins. When it raises the version, the staging release, the version
    comment and the promotion summary warn that the titles asked for less; a
    higher level that leaves the version as it is still sets how far a changed
    crate moves. The script runs repository code, so each later job takes only
    the level from the build, and only when `level-check` is set, and applies
    it to the version job's result itself.
  - The staging release, the version job's summary and the promotion summary
    list each change with the release it asks for. The version job reads pull
    requests, so the stage call needs `pull-requests: read`.
  - A package released earlier with byte-identical contents is left as it is.
    When a build's contents changed but no change inside `paths` counted, the
    staging run warns that it cannot be promoted: widen `paths` or merge a
    `Release-As`.
  - **Unchanged packages.** With `skip-unchanged: true`, a build whose
    packages all hold the same files as the latest release releases nothing.
    The version, the source commit (`gitHead`), and the version the usage list
    names and the analyzer that made it are not compared, since every build
    records them anew. Nor is the version in the files `version-files` names,
    paths inside each package such as the module an SDK sends in its
    User-Agent: there it counts as the same wherever it stands alone, with no
    digit, letter, dot, plus or hyphen beside it. Every other file is compared
    as it is, so a dependency pin that matches the versions still counts. The build carries the released packages at the released
    version, so promotion finds them published and publishes nothing, and the
    source commit stays the one that last changed them. Its changes still count
    toward the next release. It suits a package built from more than its own
    files, such as a service's API types, where most merges change the service
    and not the package. A
    package with no release at that version, or any changed file, releases
    every package as usual; so does a pack that writes the version into a file
    `version-files` does not name, or anything else that differs per build
    into any file, and a release
    whose promotion stopped before it moved `latest`. Of a file's mode
    only the executable bit counts. A `Release-As` above what the changes ask
    for releases even when no file changed, so a line can reach 1.0.0 that way.
    With `level-check`, the level sets the version of a build whose files
    changed; a build whose packages all hold the release's files still
    releases nothing, whatever level the script wrote. That suits a generated
    SDK, where the build finds out both whether anything changed and how much.
    It cannot be combined with `crates`, which it does not compare; the build
    checks that before anything else. Only the build job can compare, so later
    jobs take its word only when the input is set, and promotion still checks
    that the files are the release's.
- **Moving to computed versions.** Builds staged before it keep the version
  their `package.json` gave them and still promote. A caller moving its pins
  grants `pull-requests: read` to the stage call, passes the paths its push
  trigger filters on as `paths`, and packs at `$RELEASE_VERSION` instead of the
  `package.json` version. Where `package.json` is ahead of the latest release
  with an unpromoted bump, the moving pull request's description carries
  `Release-As: <that version>` so the bump is kept. A repository that checked
  its `package.json` bump against a rule of its own moves the rule into
  `level-check`.
- **Retries.** Every publish step accepts its own earlier work: a version already
  published with the same integrity, a tag on the same commit, an existing
  release missing assets. Anything else stops before writing. Channel tags never
  move to an older version; a temporary `candidate-<run>-<attempt>` dist-tag is
  left only by a failed run.
- **Exact-commit verification.** Set `ci-workflow`, inline `verify`, or both
  for a real publication. After version selection, the read-only build runs
  inline verification on the source SHA; a separate job waits only when a
  workflow is named, up to `ci-wait-minutes` (default 20) for its main push on
  that SHA. Without a workflow, this job reports that the build is responsible
  and does not poll. The publisher needs both jobs to succeed. Neither a
  missing gate nor a failed, skipped, or cancelled prerequisite can publish.
  `dry-run: true` verifies and packs without publishing and is the only mode
  allowed outside `main`.
- **Checking a pull request.** Run the stage call as a dry run on
  `pull_request` to find on the pull request what staging would refuse after
  it merges. The run builds the merge commit GitHub tests, and the version job
  counts the pull request by its title and description, as staging will once
  it is merged, when it touches `paths`. A crate it changes must already carry
  the version the merged build needs: a crate released as `0.1.0` that a
  `feat:` pull request changes must be `0.2.0`. The publish job never runs outside `main`, so the
  write permissions the call grants are not used. Leave `edited` out of the
  trigger by default: GitHub fires it on every description edit, including bot
  footers and review summaries, which restarts or cancels in-flight dry runs;
  add `edited` only where a title or `Release-As` edit must re-run the check
  (such as a repository that checks crate versions). A workflow with a
  concurrency group gives pull request runs one of their own, so they never
  queue with staging.
  ```yaml
  on:
    push:
      branches: [main]
    pull_request:
      types: [opened, synchronize, reopened]
  jobs:
    stage:
      uses: photon-hq/buildspace/.github/workflows/package-stage.yml@<reviewed-commit-sha>
      with:
        dry-run: ${{ github.event_name == 'pull_request' }}
        # the rest of the call as above
  ```
- **Source and repository.** A build for GitHub Packages records in each
  package's `package.json` the `repository` it is built from
  (`git+https://github.com/<owner>/<repository>.git`, keeping a `directory`
  the package declares) and, as `gitHead`, the newest `main` commit at or
  before the build that touches `paths`, or the build's own commit when
  `paths` is empty. npm records both when it publishes a Git checkout; a
  packed `.tgz` has neither. A build whose `paths` did not change records the
  same commit as the build that released it, so unchanged packages stay
  byte-identical. A build that releases no new version leaves a package as
  packed when its files already are its release, such as one released before
  this. A `repository` naming another source is replaced, with a warning.
  Packages for npmjs get neither.
- **Usage list.** Each package, on either registry, also ships
  `dist/proto-usage.json`: the RPCs, message fields, enum values and Restate
  handlers of other services it uses, per exported member, empty when it uses
  none (`.github/compat/proto-usage`). A service's compat check merges the
  members it imports, at the version it locked. A package whose scripts run
  nothing, at most an empty `export {}` as a build of types alone leaves, uses
  nothing whichever project shares its name, so it ships the empty list; a
  build of such packages alone does not analyze the checkout. A CommonJS build
  of types alone leaves `"use strict"` and an `__esModule` marker, so it is
  analyzed like any other package and gets the list of the project that shares
  its name. A version
  already released keeps the list it was released with. A package with no
  TypeScript project, or whose analysis fails, is published without one, with
  a warning; its consumers then report it as unknown, never as using nothing.
- Each publication sends `photon-hq/renovate` an `internal-package-published`
  dispatch, so the repositories that use the package get their upgrade pull
  requests without waiting for its 15-minute schedule. It needs the `APP_ID` and
  `APP_PRIVATE_KEY` GitHub App; a caller without them relies on the schedule.

Local validation: `node --test test/package-*.test.mjs test/release-version.test.mjs` (after
`npm ci --prefix .github/package-release`) and `python3 -m unittest discover -s test`
(the crate packaging test runs when `cargo` is installed).

#### Publishing on merge

An internal package can publish its stable version as soon as its pull request
merges: the pull request's review is the approval. Call the promote workflow
right after the stage workflow, in the same run, with `merge-approves: true`:

```yaml
# .github/workflows/publish.yml
name: Publish
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened]
concurrency:
  # One release of this repository at a time. A merge waiting behind it is
  # replaced by a newer one, whose build carries both. A pull request's newer
  # run cancels its older one.
  group: publish-${{ github.event_name == 'push' && 'main' || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
permissions:
  contents: read
jobs:
  stage:
    uses: photon-hq/buildspace/.github/workflows/package-stage.yml@<reviewed-commit-sha>
    permissions:
      contents: write
      packages: read
      actions: read
      attestations: write
      id-token: write
      pull-requests: write # comments on a pull request what merging publishes
    with:
      ci-workflow: ci.yml
      pack: pnpm release:pack
      dry-run: ${{ github.event_name == 'pull_request' }}
      announce-version: true
  promote:
    needs: stage
    if: github.event_name == 'push'
    uses: photon-hq/buildspace/.github/workflows/package-promote.yml@<reviewed-commit-sha>
    permissions:
      contents: write
      packages: write
      actions: read
      attestations: read
    with:
      staging-version: ${{ needs.stage.outputs.staging-version }}
      merge-approves: true
```

- **Only a push to `main` skips the environment.** With `merge-approves`, a run
  started by a push to `main` publishes without waiting for the `production`
  environment; a dispatched run, or a run on any other event or branch, still
  waits for its reviewers. Set it only where `main` requires reviewed pull
  requests. Every other promotion check still applies.
- **One release at a time.** The version is computed from the latest
  production tag before the build. Two merges whose runs overlapped would
  compute the same version for different contents, and the second promotion
  would refuse it. The workflow-level `concurrency` group above runs one
  release at a time and keeps only the newest waiting run, which builds every
  change merged before it. GitHub does not promise the order in which waiting
  runs start, so an older merge's run can, rarely, replace a newer one: the
  newer changes then go out with the next merge, or rerun the newest `main`
  run to release them at once. Each pull request gets a group of its own,
  where a newer run cancels the older.
- **The version on the pull request.** With `announce-version`, the stage
  call comments on a pull request what merging publishes, such as
  ``Merging publishes `@acme/adapter` **0.8.0**, a minor release after
  `v0.7.2`.``, with a warning when the title is not a Conventional Commit and
  so counts as a patch, or when `level-check` raised the version. The comment is updated on every run and removed when
  merging would publish nothing, except that with `skip-unchanged` it says
  merging publishes nothing because the packages are unchanged; a run whose
  pull request was pushed to, or had its release level, Conventional Commit
  warning, or `Release-As` footers changed after it started, leaves the comment
  alone, while edits that leave those unchanged (such as bot footers,
  description prose, or rewording a Conventional Commit title at the same
  level) still let it comment. A run whose build fails
  leaves the comment as the last successful run wrote it, naming the commit it
  was computed for. The version is computed against `main` as the run found it:
  a release from another merge since then shows only once the pull request runs
  again, after a push or a rerun of its latest run (or an edit when the
  trigger includes `edited`). The merge's own
  run computes the version again from the latest release. It needs
  `pull-requests: write` on the stage call; with only `pull-requests: read`,
  which the stage call always needs, the run passes and warns. A title or
  `Release-As` edit updates the comment on the next new event, such as a push
  or reopening the pull request (a rerun replays the original event payload),
  or automatically if the trigger adds `edited`. Leave `announce-version` off where
  merging only stages a candidate.
- **Only the stable version is published.** Upgrading a repository's BuildSpace
  pin to this version stops publishing `X.Y.Z-staging.*` packages and leaves the
  `staging` dist-tag untouched. Move the pin in the same pull request that
  switches the repository to publishing on merge (or once nothing installs its
  staging versions). The stage call still creates the build's prerelease, which
  holds the candidates and names the build, and outputs its `staging-version`;
  a manual promote call with a blank `staging-version` promotes the latest
  staging prerelease. Downstream repositories are notified when promote
  publishes the release. A pull request's dry run publishes nothing.

---

### Package consumers

**Workflow:** `.github/workflows/package-consumers.yml`

- On a PR that changes a published package, comments which deployed services
  use it and at which version in production, in staging and on main. The comment
  is updated on every push and removed when the PR no longer changes a package.
  A change to crates alone posts nothing unless some service uses them, even
  when some services could not be checked.
  It only informs, so an error does not fail it: an organization ruleset
  requires it on the repositories that publish packages. A failed read of
  application-manifest or a missing App secret shows as a failed step and
  leaves the previous comment as it was; only a timed-out job fails. Runs of a
  PR queue rather than cancel each other, and a merge queue or a public
  repository runs it without reading anything.
- A changed package is the innermost one owning a changed file: an `@photon-hq/*`
  npm package that is not `private`, a library crate, or a buf module named
  `buf.build/photon-hq/<module>`, whose SDKs are `@buf/photon-hq_<module>.*`.
- Services and the commits they run come from application-manifest
  (`clusters/photon-production-usw2` and `clusters/photon-staging-usw2`); main is each
  service repository's default branch. Uses are read from every
  `pnpm-lock.yaml` and `Cargo.lock` in that commit, transitive ones and npm
  aliases included, and an indirect use names the direct dependency it comes
  through. A commit with an npm or Cargo project but neither lockfile is listed
  as not checked; one with no such project (lago) cannot use the packages. The
  caller's own services are left out.
- Everything is read with git: each repository is fetched shallow and without
  file contents, and then only the files read, deployment refs and lockfiles.
  A run spends none of the App's hourly REST API requests, which its other
  workflows share.
- dashboard-v2, landing-v1 and mcp-internal are not deployed from
  application-manifest, so only their main is checked and the comment says so.
- A buf SDK version shows its module commit and that commit's date. The comment
  ends with the head commit it describes, so a stale one is visible after a
  failed run.
- A cell is `—` when the service is not deployed there, `none` when that commit
  does not use the package and `?` when it could not be checked.
- Public repositories must not call it, and the job skips them: their comments
  and Actions logs would expose internal service names, dependencies and
  production versions. PRs from forks are skipped too.
- Never runs the caller's code. `APP_ID`/`APP_PRIVATE_KEY` mint a token with
  only `contents: read` across the owner's repositories; the comment is written
  with the job token.
- To add a repository, add it to the organization ruleset that requires
  `.github/workflows/package-consumers.yml` from `photon-hq/buildspace`, and
  remove its own caller if it has one. The organization secrets `APP_ID` and
  `APP_PRIVATE_KEY` must be available to it: without them the check still
  passes but never comments. A repository not in the ruleset can call it
  instead:

```yaml
on:
  pull_request:

jobs:
  consumers:
    uses: photon-hq/buildspace/.github/workflows/package-consumers.yml@<reviewed-commit-sha>
    permissions:
      contents: read
      pull-requests: write
    secrets:
      APP_ID: ${{ secrets.APP_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
```

---

### Compat checks

**Workflow:** `.github/workflows/compat.yml` · **Code:** `.github/compat/`

Checks a change against the versions staging and production actually run (M3).
An organization ruleset requires it on pull requests. A repository's
`release-preflight.yml` calls it with `target: production` before a promotion.

- **Plan** reads application-manifest and the repository's `.github/compat.yaml`
  and lists the checks that apply. Each check then runs in a job of its own, in
  parallel, so the pull request lists them one by one. **Report** writes one pull
  request comment, updated in place on every push, and uploads `compat-result`.
- A pull request is checked against staging. Checks of what the repository itself
  changes (proto, migrations) also compare with production, because main can
  reach production at any time. A promotion is checked against production.
- The running commit of a service is the `ref` in application-manifest's
  `deployment-ref.yaml`, confirmed by the GitHub Deployment `staging/<service>` or
  `production-usw2/<service>` that `argocd-photon[bot]` marks successful with the
  declared images. Until that
  confirmation, every `ref` declared since the last confirmed one may still run,
  so all of them count; one that cannot be found leaves the check undecided.
- A promotion with `app` checks that app, and reports it when the target
  environment does not run it from this repository.
- A check is a hint until its `mode` is `required`. A hint reports and never
  fails the workflow. A required check fails on a finding, and when its job
  breaks before deciding. An undecided result (unreadable source, unresolved
  dependency) is a hint before merging and fails a required check before
  promoting. Once a check is required, an invalid `.github/compat.yaml` fails
  too, and so does a promotion whose report did not finish.
- Each finding gives the location, the problem and what to do. Findings in the
  repository's own files are also annotated on the diff. The comment opens with
  a sentence on what was found and a numbered list of what to do, then each
  check's findings, with what the checks could not decide folded at the end.
  Findings that share a sentence (one principal denied several RPCs, one fake
  rejected by several workloads) are one line that lists what differs and where;
  three or more others of a check that ask for the same thing are merged too,
  except what blocks. Each job's summary lists every result as a row, uncut,
  with the commits each service runs.
- Which code a workload runs follows from its image: the Dockerfile its
  `publish-image.yml` job names builds one workspace package (the one a
  `pnpm --filter`, `--scope` or `turbo prune` in it names, else the nearest
  `package.json` above it), and the image runs that package and the workspace
  packages it depends on. A Node.js Dockerfile with no package above it but the
  root's runs the whole repository; one on another base runs none of its
  TypeScript unless it names a package. Code in no workspace package but the
  root's may run in any image that runs TypeScript, so in none when no image
  does. Code in a package no image builds (an archive, e2e tests) is not checked,
  unless `roles` paths in `.github/compat.yaml` claim it. A Dockerfile path a
  run-time matrix fills in (`apps/${{ matrix.name }}/Dockerfile`) is matched to
  the image by directory name. `apps.<app>.images` names the Dockerfile of an
  image no `publish-image.yml` job builds, and `roles` decide which workload
  runs which code where they are set.
- `compat-result.json` (artifact `compat-result`) holds every check's status,
  findings and `unmet` conditions, for M4 to re-run on. An unmet condition is
  `{ type, ...fields }`; the types so far:
  - `contains`: `branch` of `repository` contains `commit`.
  - `running`: `service` runs a commit containing `contains` in `environment`.
  - `manifest`: application-manifest's `path` in `environment` contains `contains`.
  - `allowed`: `environment` lets `principal` call `rpc` on `service`.
  - `not-called`: no commit `environment` runs of `service` calls `rpc`.
  - `payload-read`: `app` (or, without it, some reader) running in `environment`
    reads the Aerial marker `marker`.
  - `not-running`: `environment` no longer runs `app` at `commit`, Restate
    revisions included.
  - `routed`: `environment`'s Traefik sends `method` `path` (a Hono route) to `app`.
  - `authorized`: the authorizer `environment` runs admits `method` `path`.
- Reads the caller's code with git, except **Config boot**, which builds the
  commit's images and starts them in containers with no network (see Config
  check), and **Usage**, which installs its dependencies with scripts and
  pnpmfiles off (dropping the lockfile's `pnpmfileChecksum`, which a frozen
  install would otherwise refuse) and parses it. The package manager reads the package tokens from
  a separate npmrc; neither it nor the parser gets a token, cloud credential,
  Corepack setting or git of the checkout's in its environment. A merge queue, a
  public repository, a fork's pull request and a Dependabot run are not checked.
- Reads other repositories with the read-only Compat GitHub App: its client ID in
  the organization variable `COMPAT_APP_CLIENT_ID`, its key in the organization
  secret `COMPAT_APP_PRIVATE_KEY`, and only Contents: read and Deployments: read.
  Without them every check is undecided, which only reports until a check is
  required.
- Installs packages with `COMPAT_PACKAGES_READ_TOKEN` (GitHub Packages of every
  repository; without it, the job's token) and `BUF_TOKEN` (Buf's generated npm
  packages, and modules `buf build` resolves; buf gets it for `buf.build` only).

#### Call allowlist

Every RPC the code calls must be allowed, in the target environment, by the
AuthorizationPolicies of the Service its URL variable names, and that Service
must exist. **Usage** lists what the checked commit calls (`.github/compat/proto-usage`,
wrapper packages included). The check renders application-manifest with
`kustomize build`, follows each workload's env var (`value`, ConfigMap, field
reference) to the Service, and decides the call as Istio ambient does: the
waypoint's policies for the Service and its waypoint (paths, methods, ports,
DENY first, `*` wildcards), then each pod's ztunnel policies for the caller (or
the waypoint) on the port that pod is reached on.
Retained Restate revisions run older commits and are not the checked one's; one
pinned by hand (`photon.codes/callback-revision` or `photon.codes/restate-revision`)
names no commit, so a change to its app's workloads, its image included, or
callee Services leaves it undecided.

- A call is reported when a policy denies it (`not-allowed`) or its URL names no
  Service (`url-no-service`); the finding names the policy to add the path to.
  A variable no workload sets is the config check's to report.
- Only what the change adds is reported. The usage list holds every call the
  code may make, so it also holds calls that are never made. The check
  evaluates the usage list of each commit the environment runs against the same
  manifest, workloads and roles; a result every one of them shows too is not
  this change's, and the comment only counts it ("Not this change's"). When a
  running commit is unknown or its usage list cannot be read, everything is
  reported. A call that is denied and really made by the running commit is
  therefore not repeated on later pull requests: the environment shows it.
- Undecided: a URL from a Secret or built at run time, or a variable a source of
  unknown keys may set, a client whose base URL is not an env var or literal,
  `ipBlocks` and `when` conditions, CUSTOM policies, an app that did not render,
  and gaps in the usage list.
- Not checked: when clients of one proto service take their URL from an env var
  and from a literal, the literal is not checked while the variable is set.
- On an application-manifest pull request it checks the other way: for each app
  whose workloads or callee Services the change touches, every commit the
  environment runs (and every retained Restate revision) is checked before and
  after; a call the change breaks is reported (`still-called`, `url-broken`).
  A Service only a literal URL in the code names is not seen there: the
  caller's next check catches it.
- A workload's calls are those in the code its images build. When one image
  runs as several workloads in different roles, map the code to workloads with
  `roles` in `.github/compat.yaml`: roles narrow the code a workload's image
  builds. Of that code, what no role claims runs in every workload of the
  image; what a role claims runs only in that role's workloads. A finding's key
  names the caller, the Service, its port and the RPC. A denied call in a repository
  of several images, by a workload whose image's code is unknown, is undecided
  (`code-unattributed`) under the denial's own key.

#### Provider readiness

Everything the code uses from another service's proto module (RPCs, messages,
fields, enum values, with their numbers) must be in that service's proto at
every commit the target environment may run; every Restate handler it calls must
be served there. **Usage** lists what the checked commit uses and from which
SDK; the SDK names the buf module (`@buf/photon-hq_<module>.*` is
`buf.build/photon-hq/<module>`), and the deployed repository whose `buf.yaml`
declares the module is its provider. The check runs `buf build` on each running
commit of the provider (`.github/compat/proto.mjs`, shared with the proto
compatibility check). The code compiled against its SDK, so only what it uses
and the provider lacks is reported: an SDK newer than the provider is fine
while the new parts are unused. As in the call allowlist, only what the change
adds is reported: a result that each commit the environment runs of this
repository shows too is counted under "Not this change's".

- Reported: a symbol the provider does not have (`rpc-missing`,
  `message-missing`, `field-missing`, `enum-value-missing`), a field or enum
  value it numbers differently (`field-renumbered`, `enum-value-renumbered`),
  and a Restate handler missing from the running commit that defines the
  service (`restate-handler-missing`). Uses through a wrapper package name it.
- Not checked: a module the repository publishes itself (it ships with the
  code), a module no deployed repository publishes (shared types only), a
  module the deployed commits no longer declare (the provider renamed or
  dropped it), generated code kept in the repository instead of a Buf SDK,
  and SDKs not named `@buf/photon-hq_<module>.*` (the check cannot tell their
  module).
- Undecided: several deployed repositories declare the module, or one that
  might could not be read (every commit a repository's apps declare is read);
  a provider app whose running commits could not be listed (its declared
  commit is still checked); a running commit that does not build; a field the
  analysis could not pin to one message; a Restate service named by an env var
  or that no running app is seen to define (a namespaced name, `*-orders`,
  matches only namespaced definitions); a generic Restate call whose handler
  name the analysis cannot read; a Restate call whose serving apps pass while some running usage lists or earlier
  running commits could not be read; and gaps in the usage list. Restate
  services are found in the usage lists of every running app, which needs the
  S3 cache to be fast.
- Cost: provider symbols are not cached yet. Check jobs only read the cache and
  Produce does not compute them, so every run fetches and runs `buf build` on
  each running provider commit, four at a time (usage lists likewise).

#### Proto compatibility

A change to the repository's own buf modules must not break what runs. The
check runs `buf breaking` with the `WIRE_JSON` rules, whatever the repository's
`buf.yaml` says, against the module at every commit of the repository's apps
in staging and production, and against every SDK version a running caller pins
(read from the caller's lockfiles, the BSR commit found by the prefix in the
version). `WIRE_JSON` does not report a deleted service, method or message, nor
a field or enum value deleted with its number and name reserved, so a deleted
symbol that a running caller's usage list still uses is reported as well
(`still-used`), with the caller's file and line. Internal event messages live in
the same modules and are covered alike.

- On a pull request only what the change adds is reported: the base is checked
  against the same and its results are left out, and a change that touches no
  module is not checked. A promotion has no base, so everything counts, and a
  deletion is measured against what runs.
- Rules for authors: adding is always fine; a deletion waits until no running
  caller uses the symbol (callers stop using it, that version reaches
  production, then delete, reserving a field's number and name); a field's
  number or type never changes.
- The check gives `buf breaking` a copy of each `buf.yaml` cut to `version`,
  `modules` (`path`, `name`, `excludes`), `deps` and the `WIRE_JSON` rules:
  the pull request controls the file, so its `plugins`, `lint` and a module's
  own `breaking` never reach buf, and a path that leaves the workspace is
  refused.
- A module the change deletes or renames is compared too, on a pull request:
  a symbol of it that a running caller still uses is `still-used`. A workspace
  a running commit or the base does not have yet is new, not an error.
- Callers are found from `pnpm-lock.yaml` and `Cargo.lock` only. A caller with
  a `package.json` or `Cargo.toml` and neither of those (Bun, npm) is
  undecided; Go callers, and Rust callers that pin an SDK another way, are not
  seen.
- Undecided: a module or comparison that does not build, an SDK version with no
  matching BSR commit, a caller with no lockfile the check reads or that cannot
  be read, a caller's usage list that is not cached and cannot be computed, and
  commits that may still run but could not be read.

#### Aerial messages

Runs application-manifest's payload gate (`scripts/payload-gate/`) on pull
requests of the repositories its `payload-versioning/inventory.json` lists, so a
writer that emits a marker no running reader reads, or a reader that stops
reading a marker, is reported before merge instead of on the image's GitOps pull
request. A hint for now.

- The gate's code and inventory have one copy, on application-manifest's main.
  For this check only, the check job fetches that main with the Compat App's
  token and runs `npm ci --ignore-scripts` there, then imports the gate. The
  gate reads the checked commit's lockfile, its committed schema declarations
  and published package archives; it never runs the commit's code. If the fetch
  fails, the check is undecided.
- Running is the image main declares for each app in the cluster, and retained
  callback Deployments count as running too. The checked commit's surface is
  compared with that image, not with the pull request's base, so a change that
  is merged but not yet deployed shows up on later pull requests too.
- Findings: `reader-missing`, `no-reader`, `writer-unsupported` and
  `read-dropped`; any other message from the gate is `incompatible`, with its
  text. A `reader-missing` or `no-reader` adds a `payload-read` unmet condition.
- Undecided: the gate cannot resolve an image (missing lockfile pin, unreadable
  source, an image main cannot name), or the gate or its inventory cannot be
  read. An unreadable inventory runs the check on every repository.
- application-manifest pull requests are not checked here: they run the gate
  themselves.

#### Migration

A drizzle PostgreSQL migration may drop a table, column, type or enum value only
when no version staging or production runs still has it in its drizzle schema,
and a migration a running version applied must not change. Migrations are what
each folder's `meta/_journal.json` lists; a schema is the last drizzle-kit
snapshot (version 7) at or before a version's last migration. SQL is read with
Postgres's own parser (`.github/compat/migration`).

- Running versions are the declared commits and every retained Restate revision
  (its commit from the `app.kubernetes.io/version` label, a `sha-<commit>` tag or
  a digest the current `deployment-ref.yaml` declares).
- A pull request is checked for the migrations it adds, against staging and
  production; a promotion for those the environment has not applied. A running
  commit the promoted one does not contain (a rollback) is not compared.
- A DROP an older version still uses is `still-used`, with a `not-running` unmet
  condition per version; an edited or removed applied migration, or a changed
  journal `when`, is `migration-edited`.
- When nothing running uses what a DROP removes, the comment says so under
  "Checked and safe". That vouches for the DROP alone: renames, type changes,
  constraints and locks are the organization's Squawk check, and its
  `allow-unsafe-migration` label waives all of its rules at once.
- A running version is a whole repository commit: in a repository with several
  apps, an app that does not use a folder's database still counts as a user of
  its schema. This errs toward a finding.
- Undecided: SQL built at run time, a file that does not parse, an unreadable
  journal or snapshot (one version at a time), and any running version or
  revision whose commit cannot be read. None of them is ever called safe.

#### Public routes

Every HTTP route the repository's Hono apps serve must reach them through the
target environment's Traefik, and pass the authorizer when Traefik forwards it
there. The check reads the routes from the source with the TypeScript parser
(`.github/compat/public-routes`, its own `package.json`): `createApp()` or
`new Hono()` apps, `createRouter()` chains, `.route()` mounts, `.basePath()`,
and paths that are constants. It renders application-manifest with
`kustomize build`, tries each route on every host and stripped prefix of the
IngressRoutes that send to the app's Services (each `:param` tries `0` and the
TypeID shapes the rules ask for, those its `{regexp}` accepts), and picks the
rule as Traefik v3 does (highest priority; a rule's length when it sets none or
0). A rule whose middlewares include
an `ops/guarded-*` chain goes through the authorizer, whose `policy.yaml` at
every commit the environment may run must admit the method and path.

- When the repository deploys one app in the environment, all its Hono apps
  are that app's. When it deploys several, a Hono app is checked against the
  apps running an image whose code covers it, or, where `.github/compat.yaml`
  sets `roles` paths, against the apps whose paths cover it. One neither covers
  is undecided (`app-unmapped`) and gets no findings: which app serves it is
  never guessed from where its routes land. Hono apps in code no image builds
  are not checked.
- An app counts as public once one of its routes reaches it; the others are
  internal and not checked. A pull request's new routes in an app no
  environment routes to are reported as undecided (`app-unrouted`), in case
  they are its first public ones; an internal app needs nothing, as it shows
  only on the pull request that adds them.
- A route is reported when Traefik sends it nowhere (`not-routed`), to another
  app (`routed-elsewhere`), or to the authorizer, which admits no route for it
  (`not-authorized`).
- Undecided (a hint; exemptions do not apply to it): a rule that matches on
  headers, query or client address, or uses a matcher with several arguments
  (v2 syntax), a route that reaches none of an app's hosts while one of its
  rules may listen on a host no `Host` names, a route whose samples do not
  cover every ID shape it accepts (more than 20000 combinations, or a
  `{regexp}` no sample value matches), a path or router the reading cannot
  follow (a `let` path or a parameter included), an app that did not render,
  and a `policy.yaml` that cannot be read or has a route without a path or
  methods.
- Not checked: the policy's `subjects`. A route the authorizer admits only for
  some subjects still answers 403 to the others. An `.all()` route is checked
  as `GET`.

#### Flag declarations

A feature flag declared with `defineFlag`, from the `/define` module of the
organization's flag package, must be removed, or get a later date, once its
optional `expires` date has passed. The check runs for repositories with a
TypeScript file that names such a module, tests aside, and reads the
declarations with the TypeScript parser (`.github/compat/flags.mjs`).

- `flag-expired`: `expires` is before today, in UTC. The flag still passes on the
  day itself. Every pull request reports it until the flag is gone, whoever
  opened it. A promotion is not checked, so a date never holds back a release.
- `flag-not-literal`: a `key`, `owner` or `expires` is not a plain string, or
  `requires` not a list of them.
- `flag-not-object`: the definition is a variable, or has a spread or a computed
  name.
- `flag-not-direct`: `defineFlag` is not imported by name and called: it is
  renamed, re-exported, passed on, or taken with the whole module (`import *`,
  `import()`).

The last three are reported because what they declare cannot be read.

#### Cache

`ctx.cached` keeps a result per `kind` (tool and version), repository and commit,
in memory and in the S3 bucket `COMPAT_CACHE_BUCKET`, under
`compat/v1/<kind>/<owner>/<repo>/<sha>.json`. An entry is written once and never
changes. Every run of `compat.yml` may read it (role
`COMPAT_CACHE_READ_ROLE_ARN`). Only **Produce** writes it: application-manifest's
`compat-cache.yml` runs `compat.yml` with `mode: produce` after every deploy
(role `COMPAT_CACHE_WRITE_ROLE_ARN`, which only that workflow on
application-manifest's main can assume), so the usage list of every running
commit is already there; run it by hand to backfill. It also stores each
deployment ArgoCD confirmed (kind `confirmed@1/<environment>/<service>/<images>`),
which never changes, so a job asks GitHub only about deployments not confirmed
yet. A run stops after an hour
(the Compat App token's life), and the next run goes on. An analysis that could
not read a wrapper is never stored. Without the variables a check computes what
it needs, and **Produce** fails. The Compat App must be installed on every
deployed service's repository, except those application-manifest's
`.github/compat.yaml` lists under `unanalyzed`: code the analysis cannot read
(not TypeScript). Compat never fetches them, so what they call stays undecided,
and the comment lists the ones a pull request adds. The field is read only from
application-manifest. The bucket and roles are in infra-tf
(`aws/photon-production-usw2/compat-cache.tf`).

#### Per-repository config

`.github/compat.yaml` is optional; `.github/compat/compat.schema.json` is its
schema. The repository's apps are the application-manifest services it deploys.

```yaml
version: 1
apps:
  example:                         # directory under clusters/<environment>/
    workloads:                     # the app's Deployments and the role each runs
      example-api: { role: service }
      example-worker: { role: worker }
    roles:                         # the code each role runs, when images do not tell
      worker: { paths: ["src/worker/**"] }
      plugin: { paths: ["packages/plugin/**"] }   # published, run by no workload
    images:                        # an image no publish-image.yml job builds: its Dockerfile, which also tells the code it runs
      example-api: docker/api.Dockerfile
wrappers: ["@photon-hq/example-plugin"]   # packages that call other services
fakes:                             # secrets whose format the service checks at startup
  STRIPE_SECRET_KEY: { prefix: sk_test_ }
  WEBHOOK_SIGNING_KEY: { random: 32, encoding: hex }
  ANALYTICS_DB_URL: { url: clickhouse }
  SIGNING_KEY_BASE64: { pem: rsa, encoding: base64 }
  REGION_CODE: { value: usw2 }     # committed: never a real secret
exemptions:
  - check: running-commit
    key: production/example@<sha>  # optional; so are location (a glob) and app
    reason: Rolled back by hand; the hotfix is being reverted
    expires: 2027-01-31            # optional
unanalyzed: [example-org/go-service] # read only from application-manifest: services compat never fetches
```

An exemption waives a failure, never a result the check could not decide. It is
read from the checked commit, so it is reviewed with the pull request, and the
comment lists the ones the pull request adds.

#### Config check

Starts each long-running workload of the repository's apps (Deployments,
StatefulSets, DaemonSets and RestateDeployments; Jobs and retained Restate revisions, which run an older
image, are not checked) with the variables its environment
gives it, and reports the variable and the code location that stop it.

- Values come from application-manifest's `main`, rendered with kustomize (Helm
  charts with a checksum-pinned Helm 3) as Argo CD does, including the Pod's labels, so each role gets its own. Secrets
  get fake values in their format: by `fakes` in `.github/compat.yaml` (a
  literal, a prefix, random bytes, a URL scheme or a PEM key), else by
  name (`*_DATABASE_URL` a Postgres URL, `*_NKEY_SEED` an nkey seed, `*_JWT`, a
  PEM for `*_PRIVATE_KEY`, otherwise random hex). When a service rejects only
  made-up values, it starts again with them as 32 random bytes in base64, then
  base64url, then a UUID, then letters and digits, and the first result about
  anything else (a start, or another failure) stands. Mounted ConfigMaps and Secrets
  become files; other volumes empty directories.
- The image is built from the checked commit with the Dockerfile its
  `publish-image.yml` job names, and runs with `--network none`. A preload
  (`NODE_OPTIONS=--import`) refuses every outbound connection at once and
  records the ports that listen, the variables read and the error the process
  dies of. Only Node.js images are booted.
- Listening on every TCP port the container declares passes; a workload without
  ports passes when it is still up after 15 seconds. A failure names the
  variable from the error and the first stack frame in the repository's own
  source.
- Undecided, never a failure: a fake value the service rejects in every shape, with an error
  that names the variable, a start that stops with an error naming no variable
  (such as "invalid credential"; shown with what the process said and the last
  connection refused), a variable that
  may come from a Secret whose keys the manifest does not list, a start that
  needs a connection, no listening within 90 seconds, an image that does not
  build, or a Dockerfile whose base image cannot be told.
- On an application-manifest pull request it checks the other way round: every
  workload whose variables, command or mounts the change touches is started at
  each commit its environment may run, with the manifest before and after. It
  fails only when the change stops a workload that started before, such as
  deleting or renaming a variable a running release still needs.
- The image builds get packages through the job token and the `BUF_TOKEN`
  secret, as the repositories' own builds do, under the BuildKit secret ids the
  publish job's `build-secrets` names (or the Dockerfile mounts). A secret that
  is neither a packages token nor `BUF_TOKEN` gets a fake value. On application-manifest, which
  builds other repositories' running commits, the `COMPAT_PACKAGES_READ_TOKEN`
  secret reads their packages instead.

#### Preconditions

`.github/compat/preconditions.mjs` reads what a pull request says must be in
place first, and evaluates it against what an environment runs. No check calls
it yet: writing these lines blocks nothing.

One condition per line in the pull request's description, optionally as a list
item or in backticks. Code blocks and HTML comments are ignored:

| Condition | Met when |
| --- | --- |
| `Requires: photon-hq/svc#320` | Every service of that repository runs commits that contain the pull request |
| `Requires: @photon-hq/some-contract>=7.1.0` | Every service that uses the package, directly or not, runs that version or a later one |
| `Requires: flag some-flag on` | Not evaluated yet |
| `Requires: applied photon-hq/infra#12` | Not evaluated yet |
| `Requires: confirm @login "both routes answer"` | Not evaluated yet |

- `Requires:` counts in staging before merging and in production before
  promoting. `Requires[prod]:` counts only before promoting.
- A flag's `requires` list takes what follows `Requires:`, except `confirm`.
- A condition is `met`, `unmet`, `unknown` when what decides it cannot be read,
  or `invalid` when the line does not parse or cannot apply. Unread data is
  never `met`.
- Only what already runs counts, so two pull requests in one promotion do not
  meet each other's conditions: promote the required one first. Until ArgoCD
  confirms a rollout, the commits before it count too.
- A hotfix has the pull requests its `git cherry-pick -x` records name: the
  merge commit, or all of the branch's commits. With only some of them recorded
  the condition is `unknown`. A pull request a later commit reverted is `unmet`.
- A repository no service runs from publishes packages: require the version.
- The package condition skips the services of the pull request's own repository,
  which otherwise could never upgrade. A service whose `pnpm-lock.yaml` or
  `Cargo.lock` cannot be read makes it `unknown`, unless another one is already
  behind.
- The services application-manifest does not deploy (`MAIN_ONLY` in
  `package-consumers/consumers.mjs`) have no recorded running commit: requiring
  their pull requests, or a package they use, is `unknown`.

`evaluate(parseRequires(body), { environment, ctx, api, open, source })` returns
the results and `renderTable(results, environment)` their table. Reading another
repository's pull request needs Pull requests: read, which the Compat App does
not have yet; without it that condition is `unknown`.

#### Adding a check

Add `.github/compat/checks/<id>.mjs`, list it in `checks/index.mjs` and in the
schema's `check` enum. `checks/index.mjs` describes the interface, and
`checks/running-commit.mjs` is the sample: every commit an environment runs of
the repository's apps must be in the checked commit, which catches a hotfix that
never reached main. A check starts with `mode: "hint"`. It reads other
repositories through `ctx.readFile` and `ctx.listFiles`, running commits through
`ctx.runningCommits`, and computes per-commit results through `ctx.cached`. A check that needs the
repository's code run declares `prepare(ctx)`, which runs in Plan; a job of its
own (as Config boot) acts on `ctx.prepared` and uploads its results as a
`compat-collect-*` artifact, which the check reads from `ctx.collect`.
`call-allowlist.test.mjs` rebuilds, with made-up names, the incidents the call
allowlist check was built for: a call its callee's policy did not allow yet.

#### Release preflight

```yaml
jobs:
  compat:
    if: github.ref == 'refs/heads/main'
    uses: photon-hq/buildspace/.github/workflows/compat.yml@<reviewed-commit-sha>
    permissions:
      contents: read
      packages: read                 # the config check builds the images
      pull-requests: write
      id-token: write    # the compat cache's read role
    with:
      target: production
      ref: ${{ inputs.request-sha }}
      app: ${{ inputs.app }}
    secrets:
      COMPAT_APP_PRIVATE_KEY: ${{ secrets.COMPAT_APP_PRIVATE_KEY }}
      COMPAT_PACKAGES_READ_TOKEN: ${{ secrets.COMPAT_PACKAGES_READ_TOKEN }}
      BUF_TOKEN: ${{ secrets.BUF_TOKEN }}
```

Local tests: `node --test .github/compat/*.test.mjs .github/compat/config-check/*.test.mjs` (after
`npm ci --prefix .github/blocks/check-production-dependencies` and
`npm ci --prefix .github/compat/proto-usage`) and
`python3 -m unittest test.test_compat_workflow`.

---

### Production dependency check

**Action:** `.github/blocks/check-production-dependencies`

- Shared by Kargo source-repository preflights, manual checks and pull requests.
- Pass `image-tag` (`main-<sha>` or `hotfix-<baseline>-<sha>`), `source-ref`, or
  `pull-request: true`.
- Audits what that commit has at its root: a pnpm workspace
  (`pnpm-workspace.yaml`, or a single package's root `pnpm-lock.yaml`), a Cargo
  workspace (`Cargo.toml` with its committed `Cargo.lock`), or both. A commit
  with neither fails a release check and passes a pull request check, so a
  repository that installs with npm, yarn or bun passes it unaudited.
- Reads the manifests and lockfiles from Git; never changes pins, installs
  service dependencies, or runs Cargo. Only the checker's locked public
  dependencies are installed, with lifecycle scripts disabled.
- Supports single-document pnpm v9 lockfiles and pnpm 12 multi-document
  lockfiles (toolchain graph followed by the application graph). Both graphs
  are audited; malformed or unrecognized document layouts fail.
- **npm:** all direct/transitive `@photon-hq/*` registry packages must use exact
  stable, published, non-deprecated versions. Dev, optional and peer
  dependencies are included. A workspace package's `peerDependencies` may
  instead be a range without a prerelease bound, such as `>=0.25.0`, which the
  version its lockfile installs must satisfy; that version is audited like any
  other pin. Valid local `workspace:` links are source in the same commit;
  their package dependencies are still audited. So is a registry package's
  peer that pnpm resolved to a workspace package, which the lockfile names by
  an encoded path such as `packages+kit`: it counts as local only when the
  lockfile also links that package to its own directory inside the workspace.
  An npm alias such as `npm:@photon-hq/example@1.0.0` is audited as a pin of
  its target, so an alias that keeps an old stable version passes.
- **Buf SDKs:** a `@buf/photon-hq_*` version generated from a commit that is
  not on the BSR `main` label has the timestamp `00000000000000`, such as
  `2.16.0-00000000000000-0123456789ab.1` (see Buf's
  [version syntax](https://buf.build/docs/bsr/generated-sdks/npm/)). It fails
  wherever it is declared or locked.
- **Cargo:** internal crates are the ones fetched from the owner's GitHub
  repositories, and their release is a `vX.Y.Z` tag (see
  [Package Stage and Promote](#package-stage-and-promote)). Every such crate in
  `Cargo.lock`, transitive ones included, must resolve from a `vX.Y.Z` tag at an
  exact stable version; a branch, a short `rev` or a staging tag fails. The tag
  must be a published release, not a draft or prerelease, and must still point
  at the commit `Cargo.lock` resolved. Each workspace package's own
  declarations (normal, dev, build and target dependencies, inherited ones
  included) must pin that tag with an exact `=X.Y.Z` version, the line the
  release notes print. Path dependencies are source in the same commit; their
  dependencies are still audited.
- **Cargo commit pins:** a crate may instead be pinned to a full 40-character
  commit SHA, for a repository that publishes no release tags:
  `rev = "<sha>"` with no `tag` or `branch`, and no version requirement. It
  passes only when that commit is on its repository's default branch, so a
  commit that exists only on a pull request branch fails. The crate's own
  version must still be stable.
- Uses the caller's token with `contents: read` and `packages: read`. The calling
  repository needs read access to its internal packages. No Buf or AWS token.
- Verifying a crate's release or commit reads its repository, which the job
  token cannot do for another private repository. Pass `crates-token`, a token
  with `contents: read` in the repositories the internal crates come from.
  Without it those crates are reported as Unknown and the check fails. A source
  with no internal crates needs no such token.
- Reports the package/version/results tables in the Actions summary and fails on
  blockers or unknown registry or release results. Kargo runs it once in
  production-ready.
- **Pull requests:** `pull-request: true` checks the commit that started the
  workflow (`github.sha`: a pull request's merge commit or a merge queue
  commit) with the version rules only. It makes no registry or release
  lookups, so it needs only `contents: read`; the release check still verifies
  publication. A crate pinned to a commit is still checked against its
  repository's default branch, with `crates-token` or else `github-token`,
  which reads public repositories. An org ruleset can require it on every
  repository.

```yaml
steps:
  - uses: photon-hq/buildspace/.github/blocks/check-production-dependencies@<reviewed-commit-sha>
    with:
      image-tag: ${{ inputs.image-tag }}
      github-token: ${{ github.token }}
```

For a source whose internal crates live in other private repositories, mint a
token limited to reading them:

```yaml
steps:
  - uses: actions/create-github-app-token@<reviewed-commit-sha>
    id: crates
    with:
      app-id: ${{ secrets.APP_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      owner: ${{ github.repository_owner }}
      repositories: |
        error
      permission-contents: read
  - uses: photon-hq/buildspace/.github/blocks/check-production-dependencies@<reviewed-commit-sha>
    with:
      image-tag: ${{ inputs.image-tag }}
      github-token: ${{ github.token }}
      crates-token: ${{ steps.crates.outputs.token }}
```

A pull request check:

```yaml
on:
  pull_request:
  merge_group:
permissions:
  contents: read
jobs:
  production-dependencies:
    runs-on: ubuntu-latest
    steps:
      - uses: photon-hq/buildspace/.github/blocks/check-production-dependencies@<reviewed-commit-sha>
        with:
          pull-request: true
          github-token: ${{ github.token }}
```

Pin the action to a reviewed commit. For manual checks, replace `image-tag` with
`source-ref: main`. A standalone checkout step is unnecessary: the action checks
out the calling repository with full history and reads the chosen ref from Git.
Local validation: `npm ci --prefix .github/blocks/check-production-dependencies`
and `node --test .github/blocks/check-production-dependencies/*.test.mjs` (Node 24+).

---

### Rust Service Release

**File:** `.github/workflows/rust-service-release.yaml`

**Compatibility workflow.** Keep its existing release policy until the caller
migrates. See the [rules and remaining callers](docs/release-label-compatibility.md).

Complete release pipeline for Rust services: checks PR labels, generates version and release notes with AI, builds binaries for Linux (x86_64), macOS (ARM64), and Windows, syncs version across all workspace crates, publishes to crates.io, and creates a GitHub Release with attached binaries.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | Yes | — | Display name for the service |
| `binary-name` | string | Yes | — | Name of the binary from `Cargo.toml` |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |
| `binary-path` | string | No | `""` | Path to crate directory (e.g., `crates/client`) |
| `crates` | string | No | `[]` | JSON array of crate paths to publish in dependency order |
| `build-env` | string | No | `""` | Compile-time env vars (e.g., `BASE_URL=https://...`) |
| `prerelease` | boolean | No | `false` | Select RC mode for an enabled release (adds `-rc.N`) |
| `release` | boolean | No | `false` | Enable the legacy release; checker failures still stop it |
| `dry-run` | boolean | No | `false` | Publisher dry run only; version commits, GitHub Releases, and configured Homebrew tap commits and pushes can still occur |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered versioning and release notes |
| `CARGO_REGISTRY_TOKEN` | No | crates.io API token (required for publishing) |

#### Example

```yaml
jobs:
  release:
    uses: photon-hq/buildspace/.github/workflows/rust-service-release.yaml@main
    permissions:
      contents: write
      pull-requests: read
    with:
      service-name: enva
      binary-name: enva
      binary-path: crates/client
      crates: '["crates/shared", "crates/client"]'
      build-env: "API_URL=https://api.example.com"
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      CARGO_REGISTRY_TOKEN: ${{ secrets.CARGO_REGISTRY_TOKEN }}
```

---

### TypeScript Service Release

**File:** `.github/workflows/typescript-service-release.yaml`

**Compatibility workflow.** New package callers use [Package Stage and Promote](#package-stage-and-promote).
See the [rules and remaining callers](docs/release-label-compatibility.md) before removing labels.

Complete release pipeline for a single TypeScript/JavaScript package: checks PR labels, generates version and release notes with AI, bumps `package.json`, creates a GitHub Release, publishes to npm, and can optionally publish the same package to GitHub Packages.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | Yes | — | Display name for the service |
| `source-sha` | string | No | `""` | Inspect and tag this exact full commit SHA; omission preserves existing behavior |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |
| `bun-version` | string | No | `latest` | Bun version to use |
| `npm-tag` | string | No | `latest` | Package tag for npmjs.org and GitHub Packages (e.g., `latest`, `beta`, `next`) |
| `no-npm-publish` | boolean | No | `false` | Skip npmjs.org publishing |
| `publish-github-packages` | boolean | No | `false` | Also publish to `npm.pkg.github.com`; requires an `@owner/package` name and caller `packages: write` |
| `working-directory` | string | No | `.` | Directory containing `package.json` |
| `build-command` | string | No | `bun run build` | Build command to run |
| `publish-command` | string | No | `npm publish` | Publisher command; target-specific registry and publish flags are appended |
| `prerelease` | boolean | No | `false` | Select RC mode; see the compatibility entry rules |
| `release` | boolean | No | `false` | Enable the legacy release; checker failures still stop it |
| `dry-run` | boolean | No | `false` | Publisher dry run only; version commits and GitHub Releases can still occur |
| `use-oidc` | boolean | No | `false` | Opt in to npm OIDC Trusted Publishing (requires caller `id-token: write` + a trusted publisher). Falls back to `NPM_TOKEN`. Default keeps least-privilege token publishing |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered versioning and release notes |
| `NPM_TOKEN` | No | npm auth token; used as the fallback when OIDC Trusted Publishing isn't configured |

#### Example

```yaml
jobs:
  release:
    uses: photon-hq/buildspace/.github/workflows/typescript-service-release.yaml@main
    permissions:
      contents: write
      pull-requests: read
      # id-token: write  # only needed when use-oidc: true (npm Trusted Publishing)
      # packages: write  # only needed when publish-github-packages: true
    with:
      service-name: notebooklm-kit
      build-command: "npm run build"
      # use-oidc: true   # opt in to npm OIDC Trusted Publishing
      # publish-github-packages: true
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}
```

> **Enabling OIDC Trusted Publishing (opt-in):** set `use-oidc: true`, add `id-token: write` to the caller's `permissions`, configure a [trusted publisher](https://docs.npmjs.com/trusted-publishers) for the package on npmjs.com, and ensure the runner has npm ≥ 11.5.1. Callers that don't set `use-oidc` are completely unaffected — they keep `contents: read` least-privilege and publish via `NPM_TOKEN` exactly as before.

**Exact-source releases:** pass `source-sha` when a merge receipt or another trusted
workflow has selected a specific source commit. The checkout, version analysis,
release notes, and tag use that commit. The shared workflow returns `version`,
`tag`, and `source-sha` outputs. A retry reuses an existing release for that source
rather than computing a second version, and an existing tag pointing elsewhere
is rejected. The main-branch version bump remains separate from the pinned source;
package publishing applies the computed version to its pinned checkout.

Omitting `source-sha` retains existing caller behavior. Source-aware caller changes
must be deployed after these workflow and composite-action changes reach `main`.
Run `node --test test/source-release.test.mjs` for the exact-source regression tests.

> **Publishing to GitHub Packages (opt-in):** set `publish-github-packages: true` and add `packages: write` to the caller's `permissions`. The package's `name` must be scoped to the repository owner (for example, `@acme/app`). BuildSpace authenticates with the automatic `GITHUB_TOKEN`, so no PAT or additional secret is required. Leave `no-npm-publish` as `false` to publish to both registries, or set it to `true` for GitHub Packages only.

---

### TypeScript Monorepo Release

**File:** `.github/workflows/typescript-monorepo-release.yaml`

**Compatibility workflow.** New package callers use [Package Stage and Promote](#package-stage-and-promote).
Its shared build version differs from this workflow's independent package versions;
see the [migration rules](docs/release-label-compatibility.md).

Complete release pipeline for TypeScript/JavaScript monorepos with independently-versioned packages. Detects which packages changed since the last release, topologically sorts them by dependency order, uses a single AI call to determine all versions and generate combined release notes, bumps each `package.json`, creates a GitHub Release with a `release/YYYY-MM-DD.N` tag, publishes all changed packages to npm in dependency order, and can optionally mirror them to GitHub Packages.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | Yes | — | Display name for the monorepo |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |
| `packages` | string | Yes | — | JSON array of packages: `[{"name":"pkg","path":"packages/pkg"}]` |
| `bun-version` | string | No | `latest` | Bun version to use |
| `npm-tag` | string | No | `latest` | Package tag for npmjs.org and GitHub Packages |
| `publish-github-packages` | boolean | No | `false` | Also publish changed packages to `npm.pkg.github.com`; every name must use the repository owner's scope and caller must grant `packages: write` |
| `build-command` | string | No | `bun run build` | Per-package build command (ignored if `root-build-command` is set) |
| `root-build-command` | string | No | `""` | Build once at repo root (e.g., `turbo build`) |
| `include-dependents` | boolean | No | `false` | Also release downstream dependents of changed packages |
| `prerelease` | boolean | No | `false` | Select RC mode; see the compatibility entry rules |
| `release` | boolean | No | `false` | Enable the legacy release; checker failures still stop it |
| `dry-run` | boolean | No | `false` | Publisher dry run only; version commits and GitHub Releases can still occur |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered versioning and release notes |
| `NPM_TOKEN` | Yes | npm authentication token |
| `APP_ID` | No | GitHub App ID (for pushing to protected branches) |
| `APP_PRIVATE_KEY` | No | GitHub App private key (for pushing to protected branches) |

#### Example

```yaml
jobs:
  release:
    uses: photon-hq/buildspace/.github/workflows/typescript-monorepo-release.yaml@main
    permissions:
      contents: write
      pull-requests: read
      packages: write
    with:
      service-name: acme
      packages: |
        [
          {"name":"@acme/app","path":"packages/app"},
          {"name":"@acme/client","path":"packages/client"},
          {"name":"@acme/create-app","path":"packages/create-app"}
        ]
      root-build-command: "turbo build"
      include-dependents: true
      publish-github-packages: true
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}
```

GitHub Packages uses the automatic `GITHUB_TOKEN`; no additional secret is needed. Every opted-in package must be scoped to the repository owner, such as `@acme/client`.

#### How It Works

```
PR merged with "release" label
        │
        ▼
┌─────────────┐     ┌───────────────────┐     ┌─────────────────┐
│ Check Labels │────▶│ Detect Changed    │────▶│ Bump Versions   │
│              │     │ Packages (topo-   │     │ (single AI call │
│              │     │ sorted by deps)   │     │  for all pkgs)  │
└─────────────┘     └───────────────────┘     └────────┬────────┘
                                                       │
                                              ┌────────┴────────┐
                                              │                 │
                                              ▼                 ▼
                                     ┌──────────────┐  ┌─────────────┐
                                     │GitHub Release │  │npm + GitHub │
                                     │(combined tag) │  │Pkg Publish  │
                                     └──────────────┘  └─────────────┘
```

---

### Go Binary Release

**File:** `.github/workflows/go-service-release.yaml`

**Compatibility workflow.** Keep its existing release policy until a binary
stage/promote path replaces it. See the [rules and remaining callers](docs/release-label-compatibility.md).

Complete release pipeline for Go binaries: checks PR labels, generates version and release notes with AI, cross-compiles for Linux (x64/ARM64), macOS (ARM64), and Windows (x64), and creates a GitHub Release with attached binaries.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | Yes | — | Display name for the service |
| `binary-name` | string | Yes | — | Output binary name |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for optional Homebrew tap commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for optional Homebrew tap commits |
| `go-version` | string | No | `stable` | Go version to use |
| `build-flags` | string | No | `""` | Additional `go build` flags |
| `ldflags` | string | No | `-s -w` | Linker flags |
| `prerelease` | boolean | No | `false` | Select RC mode; see the compatibility entry rules |
| `release` | boolean | No | `false` | Enable the legacy release; checker failures still stop it |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered versioning and release notes |

#### Example

```yaml
jobs:
  release:
    uses: photon-hq/buildspace/.github/workflows/go-service-release.yaml@main
    permissions:
      contents: write
      pull-requests: read
    with:
      service-name: my-go-tool
      binary-name: my-go-tool
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

---

### Swift Stage and Promote

Configure main-only staging before enabling staging publication, including before merging a caller migration; Swift promotion requires the `production` environment's reviewers before promotion. The [release environment setup](#package-stage-and-promote) helper configures both.

`.github/workflows/swift-stage.yml` and `.github/workflows/swift-promote.yml` release
Swift macOS `.pkg` packages, and SwiftPM libraries, the way
[Package Stage and Promote](#package-stage-and-promote) releases npm packages.
For a package, every main commit is built once, into a staging package that
staging Macs run and a production candidate from the same checkout, and
promotion releases that candidate without rebuilding it. A library builds
nothing: stage tags the commit with a manifest-only prerelease, and promotion
tags `vX.Y.Z` on it (see **Libraries** below). Versions follow the same rule
(see **Versions** there) under `vX.Y.Z` tags.

Each main push, after `ci-workflow` passes on that commit:

1. A read-only job computes `X.Y.Z` from the pull requests merged since the
   latest `vX.Y.Z`.
2. A macOS job builds the package twice from one checkout and build directory:
   the staging build at `X.Y.Z-staging.<run id>.<attempt>` and the production
   candidate at `X.Y.Z`. Each compiles with a `.env` of `VERSION`,
   `BUILD_ENVIRONMENT=production`, `RELEASE_CHANNEL` (`staging` or
   `production`) and `SECRET_ENV_VARS`, and `pkgbuild` packages it at its
   version.
3. A separate job attests both packages and publishes the GitHub prerelease
   `vX.Y.Z-staging.<run id>.<attempt>`. It holds the staging `<package-name>.pkg`,
   the candidate as `<package-name>-X.Y.Z.pkg.candidate` and
   `release-manifest.json`. GitGate and the Astrolabe self-updater install the
   first `.pkg` of the newest release on the prerelease channel, so staging Macs
   pick up every main commit, and the candidate's name keeps them off it.

Promotion, dispatched from `main` (a dispatch from another branch fails), proves
where the candidate came from and waits for the `production` environment's
reviewers. After approval it tags
`vX.Y.Z` on the source commit, publishes the release with the candidate as
`<package-name>.pkg`, and uploads that package to Jamf Pro when `jamf-url` is
set, building the uploader from the same pinned `jamf-package-updater` commit.
Nothing is rebuilt.

```yaml
# .github/workflows/release.yml
name: Stage
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        default: true
jobs:
  stage:
    uses: photon-hq/buildspace/.github/workflows/swift-stage.yml@<reviewed-commit-sha>
    permissions:
      contents: write
      actions: read
      attestations: write
      id-token: write
      pull-requests: read
    with:
      package-name: macrocosm-astrolabe
      identifier: codes.photon.macrocosm-astrolabe
      ci-workflow: ci.yml # optional: a push workflow that must pass first
      private-deps: true # optional: a dependency is one of the owner's private repositories
      dry-run: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}
    secrets:
      APP_ID: ${{ secrets.APP_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
      SECRET_ENV_VARS: ${{ secrets.SECRET_ENV_VARS }}
```

```yaml
# .github/workflows/promote.yml
name: Promote to production
on:
  workflow_dispatch:
    inputs:
      staging-version:
        description: Staging build to promote; blank promotes the newest
        default: ''
      skip-minimum-age-reason:
        description: Hotfix only; skip the staging age check and say why
        default: ''
jobs:
  promote:
    uses: photon-hq/buildspace/.github/workflows/swift-promote.yml@<reviewed-commit-sha>
    permissions:
      contents: write
      actions: read
      attestations: read
      pull-requests: read
    with:
      package-name: macrocosm-astrolabe
      staging-version: ${{ inputs.staging-version }}
      skip-minimum-age-reason: ${{ inputs.skip-minimum-age-reason }}
      minimum-staging-age: 2h # optional; 2h is the default
      jamf-url: ${{ vars.JAMF_URL }} # optional
      private-deps: true # optional: a dependency is one of the owner's private repositories
      required-releases: .github/required-releases.txt # optional: repositories that need a production release
    secrets:
      APP_ID: ${{ secrets.APP_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
      JAMF_CLIENT_ID: ${{ secrets.JAMF_CLIENT_ID }}
      JAMF_CLIENT_SECRET: ${{ secrets.JAMF_CLIENT_SECRET }}
```

- **Inputs.** `kind` is `executable` (the default), `payload` or `library`.
  `package-name`, `identifier`, `scripts-path`, `payload-path`,
  `resource-bundles`, `entitlements` and `private-deps` (with the `APP_ID` and
  `APP_PRIVATE_KEY` secrets) work as in [Swift Release](#swift-release).
  `paths`, `ci-workflow`, `ci-wait-minutes`, `environment` (default `staging`)
  and `dry-run` work as in `package-stage`. The promote call names the same
  `package-name` and `kind`, and sets `private-deps` (with the same
  secrets) when a dependency is one of the owner's private repositories.
  Set `app-token-repositories` on both calls to limit their read-only tokens to
  newline-delimited repository names. Include transitive private
  dependencies and any private `required-releases` entries used by promotion.
  A non-empty list requires `private-deps: true`. Empty lists retain the legacy
  installation-wide read access for compatibility; this fallback is deprecated.
  New callers should always list the repositories they need.
  Callers that passed `library: true` pass `kind: library` to both
  `swift-stage` and `swift-promote`.
- **Payloads.** `kind: payload` packages a `.pkg` with no
  compiled binary, as [Package Release](#package-release) does: the build
  sets up no Swift toolchain and skips the `.env`, compile and binary steps,
  so `pkgbuild` packages the contents of the required `payload-path` at the
  install root `/` with `scripts-path`, `identifier` and the version, unsigned.
  `resource-bundles`, `entitlements` and `private-deps` are
  refused. Versions, attestation, the staging prerelease, approval and Jamf
  work as for any package. Payload promotion checks `Package.resolved` when
  present, otherwise `Package.swift`. It skips SwiftPM dependency checks only
  when both files are absent.
- **Toolchain.** The build installs the Swift toolchain that the package's
  committed `.swift-version` names, or the latest Swift release when it has
  none. swiftly rewrites `.swift-version` when it selects a toolchain, so the
  build restores the committed file before building.
- **Dependencies.** Production depends only on production. Promotion reads the
  source commit's `Package.resolved` and `Package.swift` from GitHub, never
  running them, and checks every dependency fetched from one of the owner's
  GitHub repositories. A package is held to the pins of its committed
  `Package.resolved`, which the build resolved from and could not change:
  each must be a stable `X.Y.Z` (not a branch, a bare revision or a staging
  version) whose `vX.Y.Z` or `X.Y.Z` tag is a published, non-prerelease
  release still naming the pinned commit. A library, whose consumers resolve
  its requirements themselves, and a package that commits no
  `Package.resolved` are held to the requirements in `Package.swift`
  instead: each must be a version requirement written as string literals,
  with no branch, revision or prerelease bound, and its lowest version must be
  such a release. Reading a private repository's releases takes
  `private-deps`.
- **Required releases.** A build can also require other repositories to have
  a production release, such as the packages its hosts install from them.
  `required-releases` names a file at the source commit with one `owner/repo`
  a line, optionally followed by a pattern one asset of the release must
  match, where `*` matches any characters, such as `photon-hq/prism *.pkg`;
  blank lines and anything after `#` are ignored. Promotion reads the file
  from GitHub and fails unless each repository's latest GitHub release is
  published, neither a draft nor a prerelease, and matches its pattern. A
  missing file, a file that names no repository, or a line in another form
  fails it too. Reading a private
  repository's releases takes `private-deps`. Findings from SwiftPM and from
  the list are reported together in one failure.
- **Summary.** The reviewer's summary lists, in one table with the file that
  requires each, the release every dependency resolved to: the release tag
  of the version `Package.resolved` pins or of the lowest version
  `Package.swift` requires, or a required repository's latest release. It
  records the releases available when promotion resolved; SwiftPM may
  resolve a `Package.swift` requirement higher, and a release published
  later can change what a host that installs the latest release selects.
- **Staging age.** Promotion waits until every change the build carries
  since the latest `vX.Y.Z` has been on staging for `minimum-staging-age`
  (default `2h`; minutes, hours or days such as `30m`, `2h`, `1d`). The time
  counts from the publish time of the first staging release that carries the
  change, its own or a later one, so a commit whose stage published nothing
  starts with the next build. Only staging releases published after the
  latest `vX.Y.Z` count, because publishing it sends GitGate's staging Macs
  back to it until the next main push. A pull request labelled
  `min-staging-age:<age>` holds its change for that age when it is longer;
  labels never shorten the wait. Labels are read when `resolve` runs, so a
  label added while the promotion waits for approval doesn't count. If a
  `vX.Y.Z` comes out while the promotion waits for approval, publishing
  checks again from that release, because it sent staging Macs back to it;
  that check reads the labels as they are then. A skip reason given at
  resolution still applies. The
  reviewer's summary lists each change,
  its time on staging and its minimum. Reading the labels takes
  `pull-requests: read` on the promote job. An empty `minimum-staging-age`
  means the default. `skip-minimum-age-reason` skips the check, for a hotfix;
  the build still needs approval and the release notes keep the reason. A
  library, which no staging Mac runs, is
  exempt; the packages that pin it wait instead. A library's promote job
  still needs `pull-requests: read`, or GitHub refuses the run at startup.
- **Libraries.** `kind: library` builds nothing. Stage waits for CI, then tags
  `vX.Y.Z-staging.<run id>.<attempt>` with a prerelease that holds only the
  manifest, and promotion tags `vX.Y.Z` on the same commit. SwiftPM resolves
  only stable versions for a requirement such as `from: "1.2.0"`, so a staging
  tag reaches only a consumer that pins it exactly.
- **The version in the binary.** The staging build reports
  `X.Y.Z-staging.<run id>.<attempt>` as `VERSION` and the candidate `X.Y.Z`.
  Both keep `BUILD_ENVIRONMENT=production`, as release builds always have, so
  staging Macs' telemetry keeps its environment; `RELEASE_CHANNEL` tells the
  two builds apart.
- **Staging Macs after a promotion.** GitGate's prerelease channel installs the
  most recently published release, and a promotion publishes `vX.Y.Z`. A
  staging Mac running a later staging build of a GitGate package returns to
  `vX.Y.Z` until the next main push stages again. The Astrolabe self-updater
  compares versions and refuses that downgrade.
- **Promotion refuses** a build whose tag no longer names its commit, whose
  commit is not on `main`, whose candidate fails its checksum or its
  attestation (signer `photon-hq/buildspace/.github/workflows/swift-stage.yml`,
  the caller repository, `refs/heads/main` and the source commit), whose
  version is not newer than the latest `vX.Y.Z`, or that depends on the
  owner's repositories other than through production releases (see
  **Dependencies**), or whose changes have not run on staging for their
  minimum age without a `skip-minimum-age-reason` (see **Staging age**), and
  it refuses unless the
  `production` environment requires a reviewer. A build already released as
  `vX.Y.Z` from the same commit has nothing to publish.
- **Trust boundaries.** Only the build job runs caller code, and it can read but
  not write. `SECRET_ENV_VARS` and the dependency token reach only its build
  step. Promotion's own read-only dependency token reaches only its resolve
  step, which runs no caller code. The staging publish job rebuilds every
  manifest claim from the files, its own run and the version job's output.
- **Moving from `swift-release`.** The `release` and `prerelease` labels and
  `OPENAI_API_KEY` are no longer used. The first staged version follows the
  latest stable `vX.Y.Z`; `-rc.N` tags are ignored, and a repository without a
  stable tag starts at `0.1.0` unless the moving pull request carries
  `Release-As`.

Local validation: `node --test test/swift-release.test.mjs` (Node 24+, after
`npm ci --prefix .github/package-release`) and
`python3 -m unittest discover -s test -p 'test_swift*'` (requires PyYAML 6.0.3).

---

### Swift Release

**File:** `.github/workflows/swift-release.yml`

**Compatibility workflow.** New Swift callers use [Swift Stage and Promote](#swift-stage-and-promote).
See the [rules and remaining callers](docs/release-label-compatibility.md) before removing labels.

The label-driven pipeline that Swift Stage and Promote replaces. Complete release pipeline for macOS `.pkg` distribution packages: checks PR labels, generates version and release notes with AI, builds the Swift binary, creates a `.pkg`, creates a GitHub Release, and optionally uploads stable releases to Jamf Pro. A `prerelease` label or input creates an `-rc.N` GitHub pre-release and skips Jamf upload.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `package-name` | string | Yes | — | Name of the Swift binary / package |
| `identifier` | string | Yes | — | Package identifier (e.g., `com.example.mytool`) |
| `scripts-path` | string | No | `""` | Path to scripts directory with preinstall/postinstall scripts |
| `payload-path` | string | No | `""` | Path to additional payload directory whose contents mirror the install root |
| `resource-bundles` | string | No | `""` | Space-separated list of SPM resource bundle names to include in the `.pkg` |
| `entitlements` | string | No | `""` | Path to entitlements plist for ad-hoc codesigning the built binary |
| `private-deps` | boolean | No | `false` | Mint a GitHub App token so SwiftPM can clone private/internal org dependencies |
| `prerelease` | boolean | No | `false` | Enable an RC release, mark the GitHub release as prerelease, and skip Jamf |
| `release` | boolean | No | `false` | Enable the legacy release; a prerelease input or label still selects RC mode |
| `jamf-url` | string | No | `""` | Jamf Pro instance URL (leave empty to skip Jamf upload) |
| `jamf-package-priority` | string | No | `""` | Package priority in Jamf Pro |
| `jamf-package-name` | string | No | `""` | Package name to match in Jamf Pro |
| `use-blacksmith` | boolean | No | `false` | Use Blacksmith Linux runners for Linux jobs |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered versioning and release notes |
| `SECRET_ENV_VARS` | No | Compile-time env vars written to `.env` |
| `JAMF_CLIENT_ID` | No | Jamf Pro API client ID |
| `JAMF_CLIENT_SECRET` | No | Jamf Pro API client secret |
| `APP_ID` | No | GitHub App ID for private SwiftPM dependencies |
| `APP_PRIVATE_KEY` | No | GitHub App private key for private SwiftPM dependencies |

#### Example

```yaml
jobs:
  release:
    uses: photon-hq/buildspace/.github/workflows/swift-release.yml@main
    with:
      package-name: my-tool
      identifier: com.example.my-tool
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

---

### Package Release

**File:** `.github/workflows/pkg-release.yml`

**Compatibility workflow.** New callers with a `payload-path` use [Swift Stage and Promote](#swift-stage-and-promote)
with `kind: payload`. Scripts-only callers without a `payload-path` keep this workflow.
See the [rules and remaining callers](docs/release-label-compatibility.md).

Release pipeline for macOS `.pkg` distribution packages that don't contain a compiled binary. Packages payload files and scripts into a `.pkg`, creates a GitHub Release, and optionally uploads to Jamf Pro. Use this instead of `swift-release` when your package only delivers configuration files, LaunchDaemons, scripts, or other non-binary payload.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `package-name` | string | Yes | — | Name of the package |
| `identifier` | string | Yes | — | Package identifier (e.g., `com.example.my-config`) |
| `scripts-path` | string | No | `""` | Path to scripts directory with preinstall/postinstall scripts |
| `payload-path` | string | No | `""` | Path to payload directory whose contents mirror the install root |
| `use-blacksmith` | boolean | No | `false` | Use Blacksmith Linux runners for Linux jobs |
| `jamf-url` | string | No | `""` | Jamf Pro instance URL (leave empty to skip Jamf upload) |
| `jamf-package-priority` | string | No | `""` | Package priority in Jamf Pro |
| `jamf-package-name` | string | No | `""` | Package name to match in Jamf Pro |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered versioning and release notes |
| `JAMF_CLIENT_ID` | No | Jamf Pro API client ID |
| `JAMF_CLIENT_SECRET` | No | Jamf Pro API client secret |

#### Example

```yaml
jobs:
  release:
    uses: photon-hq/buildspace/.github/workflows/pkg-release.yml@main
    with:
      package-name: my-config-pkg
      identifier: com.example.my-config
      payload-path: payload
      scripts-path: scripts
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

---

### Package PR Build

**File:** `.github/workflows/pkg-release-pr.yml`

Builds a macOS `.pkg` (without compiling a binary) on every PR commit and reports status directly in the PR as a living comment. Same PR experience as `swift-pkg-pr` but for payload/scripts-only packages. If a build is already running when a new commit is pushed, the old run is automatically cancelled.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `package-name` | string | Yes | — | Name of the package |
| `identifier` | string | Yes | — | Package identifier (e.g., `com.example.my-config`) |
| `scripts-path` | string | No | `""` | Path to scripts directory with preinstall/postinstall scripts |
| `payload-path` | string | No | `""` | Path to payload directory whose contents mirror the install root |
| `use-blacksmith` | boolean | No | `false` | Use Blacksmith Linux runners for notification jobs; the macOS package build stays on `macos-26` |

#### Example

```yaml
# .github/workflows/pr.yml
name: PR

on:
  pull_request:

jobs:
  pkg:
    uses: photon-hq/buildspace/.github/workflows/pkg-release-pr.yml@main
    with:
      package-name: my-config-pkg
      identifier: com.example.my-config
      payload-path: payload
      scripts-path: scripts
```

---

### Swift Package PR Build

**File:** `.github/workflows/swift-pkg-pr.yml`

Builds a macOS `.pkg` on every PR commit and reports status directly in the PR as a living comment (updated in place, not spammy). If a build is already running when a new commit is pushed, the old run is automatically cancelled.

1. Posts a "Building..." comment on the PR (or updates the existing one)
2. Builds the Swift binary, creates a `.pkg` versioned as `pr.<PR#>.<run#>`
3. Uploads the `.pkg` as an Actions artifact (7-day retention)
4. Updates the PR comment to success (with artifact link) or failure (with log link)

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `package-name` | string | Yes | — | Name of the Swift binary / package |
| `identifier` | string | Yes | — | Package identifier (e.g., `com.example.mytool`) |
| `scripts-path` | string | No | `""` | Path to scripts directory with preinstall/postinstall scripts |
| `payload-path` | string | No | `""` | Path to additional payload directory whose contents mirror the install root |
| `resource-bundles` | string | No | `""` | Space-separated list of SPM resource bundle names to include in the `.pkg` |
| `entitlements` | string | No | `""` | Path to entitlements plist for ad-hoc codesigning the built binary |
| `private-deps` | boolean | No | `false` | Mint a GitHub App token so SwiftPM can clone private/internal org dependencies |
| `app-token-repositories` | string | No | `""` | Newline-delimited repositories a minted GitHub App token may read during the build; requires `private-deps: true`. Empty retains deprecated installation-wide read access |
| `build-flags` | string | No | `""` | Extra `swift build` arguments for the PR build only, split on whitespace. `-Xswiftc -Onone` skips optimisation (about a third less compile time) yet, unlike a debug build, still compiles code under `#if !DEBUG`; the PR `.pkg` is then unoptimised |
| `use-blacksmith` | boolean | No | `false` | Use Blacksmith Linux runners for notification jobs; the macOS Swift/package build stays on `macos-26` |

The build installs the Swift toolchain that a committed `.swift-version` names, or the latest Swift release if the package has no `.swift-version`. If the runner image already has the pinned version, the build installs nothing, which saves the minute that an install takes: pin the image's Swift to opt in. If the pin and the image's Swift are different, the run shows a notice that names the two versions. [Swift Release](#swift-release) uses the same build.

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `SECRET_ENV_VARS` | No | Compile-time env vars written to `.env` |
| `APP_ID` | No | GitHub App ID for private SwiftPM dependencies |
| `APP_PRIVATE_KEY` | No | GitHub App private key for private SwiftPM dependencies |

#### Example

```yaml
# .github/workflows/pr.yml
name: PR

on:
  pull_request:

jobs:
  swift-pkg:
    uses: photon-hq/buildspace/.github/workflows/swift-pkg-pr.yml@main
    with:
      package-name: my-tool
      identifier: com.example.my-tool
    secrets:
      SECRET_ENV_VARS: ${{ secrets.SECRET_ENV_VARS }}
```

---

### Check README

**File:** `.github/workflows/check-readme.yaml`

Runs on every PR to verify that `README.md` is up to date with the changes being introduced. Uses AI to read the README and the changed files, then determines whether the documentation needs updating. Posts a PR comment explaining what's missing when the README is stale, and automatically removes the comment when the README is brought up to date.

Flags changes to public APIs, features, configuration, install steps, and environment variables. Ignores internal refactors, test-only changes, CI tweaks, and bug fixes that don't affect documented behavior.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `blocking` | boolean | No | `false` | If `true`, fail the workflow when the README is outdated. If `false`, only post a warning comment. |

#### Secrets

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENAI_API_KEY` | Yes | For AI-powered README analysis |

#### Example (warning only)

```yaml
name: CI

on:
  pull_request:

jobs:
  check-readme:
    uses: photon-hq/buildspace/.github/workflows/check-readme.yaml@main
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

#### Example (block the PR)

```yaml
jobs:
  check-readme:
    uses: photon-hq/buildspace/.github/workflows/check-readme.yaml@main
    with:
      blocking: true
    secrets:
      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

> To enforce this as a required check, also add `check-readme` as a required status check in your branch protection rules (Settings > Branches > Branch protection rule).

---

### Update Documentation

**File:** `.github/workflows/update-docs.yaml`

Runs when a release is published. Uses [Claude Code](https://github.com/anthropics/claude-code) to analyze the changes between the current and previous release, then submits a PR to the documentation repository with any necessary updates. Focuses on API changes, new features, configuration changes, breaking changes, and deprecations.

The workflow generates a cross-repo GitHub App token from the caller-provided `APP_ID` and `APP_PRIVATE_KEY` secrets. It clones the target docs repository, updates the documentation from the release diff and notes, and opens a PR when changes exist.

AI may update authored guides through ordinary PR review. Existing target-repository rules determine edit scope and page placement. `docs-path` is a focus hint and may name a page or directory that does not exist yet. No extra directory allowlist, producer mapping, or approval gate is imposed.

For `photon-hq/docs`, the updater follows the existing Mintlify conventions and preserves producer-owned references, navigation, and locks. Dependency installation retains pnpm's normal CI behavior without forcing SDK upgrades or requiring a lockfile from targets that do not have one. The generator uses the repository's current checks: `pnpm test`, `pnpm docs:validate`, and `pnpm docs:links`. Other target repositories follow their own validation instructions.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | No | Repository name | Name of the service being released |
| `docs-path` | string | Yes | — | Documentation focus hint; existing target-repository rules determine edit scope and page placement |
| `docs-repo` | string | No | `photon-hq/docs` | Target documentation repository (`owner/repo`) |
| `docs-branch` | string | No | `main` | Base branch of the docs repo |
| `use-blacksmith` | boolean | No | `false` | Use Blacksmith Linux runners instead of `ubuntu-latest` |

#### Secrets

Configure `ANTHROPIC_API_KEY`, `APP_ID`, and `APP_PRIVATE_KEY` in the calling repository, or as organization secrets available to it. Pass all three secrets explicitly, as shown below. For inheritance restrictions, see [Required Secrets](#required-secrets). The GitHub App must have access to the target docs repository. The workflow uses its credentials to mint a short-lived token scoped to that repository.

#### Example

```yaml
name: Update Docs on Release

on:
  release:
    types: [published]

jobs:
  update-docs:
    uses: photon-hq/buildspace/.github/workflows/update-docs.yaml@main
    with:
      docs-path: advanced-kits/imessage
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      APP_ID: ${{ secrets.APP_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
```

### Update Skills

**File:** `.github/workflows/update-skills.yaml`

Runs when a release is published. Uses [Claude Code](https://github.com/anthropics/claude-code) to analyze the changes between the current and previous release, then submits a PR to the skills repository (`photon-hq/skills`) with updated `SKILL.md` files. The caller controls whether skills actually need updating via the `skills-need-update` input — when `false`, the workflow exits early without running AI or cloning the skills repo.

The workflow generates a cross-repo GitHub App token from the caller-provided `APP_ID` and `APP_PRIVATE_KEY` secrets. It clones the target skills repository, updates the skills from the release diff and notes, and opens a PR when changes exist.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `skills-need-update` | boolean | No | `false` | Whether this release introduces changes that should be reflected in the skills repo. When `false`, the workflow exits early. |
| `service-name` | string | No | Repository name | Name of the service being released |
| `skills-path` | string | Yes | — | Path within the skills repo that this service maps to (e.g., `skills/buildspace-ci-cd` or `skills/imessage`) |
| `skills-repo` | string | No | `photon-hq/skills` | Target skills repository (`owner/repo`) |
| `skills-branch` | string | No | `main` | Base branch of the skills repo |
| `release-tag` | string | No | `""` | Override the release event's tag |
| `release-notes` | string | No | `""` | Override the release event's notes |
| `use-blacksmith` | boolean | No | `false` | Use Blacksmith Linux runners instead of `ubuntu-latest` |

#### Secrets

Configure `ANTHROPIC_API_KEY`, `APP_ID`, and `APP_PRIVATE_KEY` in the calling repository, or as organization secrets available to it. Pass all three secrets explicitly, as shown below. For inheritance restrictions, see [Required Secrets](#required-secrets). The GitHub App must have access to the target skills repository. The workflow uses its credentials to mint a short-lived token scoped to that repository.

#### Example

```yaml
name: Update Skills on Release

on:
  release:
    types: [published]

jobs:
  update-skills:
    uses: photon-hq/buildspace/.github/workflows/update-skills.yaml@main
    with:
      skills-need-update: true
      skills-path: skills/my-service
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      APP_ID: ${{ secrets.APP_ID }}
      APP_PRIVATE_KEY: ${{ secrets.APP_PRIVATE_KEY }}
```

---

## How Releases Work

Package and Swift staging compute versions from merged changes, without release
labels or AI version selection. Production receives the stored candidate after
approval, without rerunning the caller's build.

```mermaid
flowchart LR
  M[Merge to main] --> V[Compute version from merged changes]
  V --> B[Prepare staging build and production candidate]
  B --> S[Attest and publish staging build]
  S --> A[Approve selected staging build]
  A --> P[Publish stored production candidate]
```

For images, [the immutable publisher](#immutable-image-publisher) builds and
attests the exact commit; Kargo handles promotion separately.

The older label-driven workflows still generate versions and publish directly.
Their [compatibility rules](docs/release-label-compatibility.md) remain in force
until their callers migrate. Deleting a gate would enable direct publishing;
it would not turn that workflow into staging and promotion.

---

## Blocks (Composite Actions)

Individual building blocks that the workflows above are assembled from. Use these directly when you need a custom pipeline.

<details>
<summary><strong>Expand all blocks</strong></summary>

---

### collect-release-context

**Path:** `.github/blocks/collect-release-context/action.yaml`

Reads release data from an existing full checkout with tags. It requires Bash,
Git and Python 3, but no credentials, model or publishing access.

Pass the required `release-tag` and optional `release-notes`. The action returns
`version` (one leading `v` removed), unchanged `release_tag` and `release_notes`,
`previous_tag` (empty for the first release), `reviewers`, and `changes_diff`.
It keeps creation-date tag order and filters team entries out of CODEOWNERS.
The diff ends at the selected tag, even when the checkout's HEAD is newer. Its
first-release base is Git's empty tree. Missing tags fail. The diff is capped at
100000 characters, with NUL bytes removed and a notice when truncated.

```yaml
- uses: actions/checkout@v5
  with:
    fetch-depth: 0
- uses: photon-hq/buildspace/.github/blocks/collect-release-context@main
  id: context
  with:
    release-tag: ${{ github.event.release.tag_name }}
    release-notes: ${{ github.event.release.body }}
```

### validate-image-source

**Path:** `.github/blocks/validate-image-source/action.yaml`

Validates the source identity for a service image and emits one immutable
`tag`. On a `main` push it takes the event SHA directly and does not check out
the repository or query a release. On a `hotfix/<namespace>/<baseline>` push it
checks out the complete history at the event SHA, requires the matching stable
release, proves that the release tag identifies the baseline commit, and proves
that the event commit descends from that baseline. Any malformed namespace,
branch, release, tag, or ancestry check fails closed.

This block owns release eligibility, while `publish-image.yml` owns image
building, digest tagging, and provenance. The publisher validates the supplied
tag and source ref; it does not decide whether a hotfix baseline is a stable
release or whether the source is descended from it. Keep this block before
both CI and publishing when a caller's image policy requires that guard.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `namespace` | string | Yes | — | Lowercase service namespace used in the hotfix branch and release name |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `tag` | string | `main-<event-sha>` or `hotfix-<baseline>-<event-sha>` |

#### Usage

```yaml
jobs:
  source:
    runs-on: ubuntu-24.04
    outputs:
      tag: ${{ steps.identity.outputs.tag }}
    steps:
      - id: identity
        uses: photon-hq/buildspace/.github/blocks/validate-image-source@<reviewed-commit-sha>
        with:
          namespace: account
```

The caller's job should grant only `contents: read` and pass the resulting
output to the publisher. The block does not publish, deploy, dispatch, mutate
settings, or retain checkout credentials.

---

### check-pr-label

**Path:** `.github/blocks/check-pr-label/action.yaml`

Inspects the requested PR labels and returns boolean flags. The caller decides
what those flags mean; the block does not publish or authorize a release itself.
The [compatibility workflows](docs/release-label-compatibility.md) still consume it,
but modern stage/promote workflows do not.

On a push or manual run, it paginates the commit's associated pull requests and
selects the merged result matching that commit and base branch. API errors and
ambiguous owning matches fail without emitting the `labels` output. If no merged
PR matches, the `labels` output includes every requested lowercase key set to
`false`, including when no pull request is associated with the commit.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `labels` | string | Yes | — | JSON array of labels to check (e.g., `["needs-review", "documentation"]`) |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `labels` | string | JSON-encoded object with lowercase keys and boolean values (e.g., `{"needs-review": true, "documentation": false}`) |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/check-pr-label@main
  id: labels
  with:
    labels: '["documentation"]'

- if: fromJSON(steps.labels.outputs.labels).documentation
  run: echo "Documentation label found"
```

---

### check-readme

**Path:** `.github/blocks/check-readme/action.yaml`

Uses AI to read the project's `README.md` alongside the PR's changed files and determine whether the documentation needs updating. Returns a boolean verdict and a one-sentence explanation. This is the block that powers the [Check README workflow](#check-readme).

The README and skills checks read every changed-file page and compare the result
with the PR's file count. An incomplete or capped list fails the check. Both
checks require a complete verdict and a nonempty reason; empty or malformed
model output fails without emitting a clean result or clearing an existing warning.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `openai-api-key` | secret | Yes | — | OpenAI API key |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `up-to-date` | boolean | `true` if the README appears current, `false` if it likely needs changes |
| `explanation` | string | One-sentence AI explanation of the verdict |

#### Usage

```yaml
- uses: actions/checkout@v5

- uses: photon-hq/buildspace/.github/blocks/check-readme@main
  id: readme
  with:
    openai-api-key: ${{ secrets.OPENAI_API_KEY }}

- if: steps.readme.outputs.up-to-date == 'false'
  run: echo "README needs updating — ${{ steps.readme.outputs.explanation }}"
```

---

### generate-release-info

**Path:** `.github/blocks/generate-release-info/action.yaml`

Generates a semantic version number and AI-written release notes by analyzing commit history since the last release. Combines `determine-publish-version` with release note generation in one step.

Both AI steps use Codex's `read-only` safety strategy and receive the supplied API key explicitly. They return text without editing the checkout or changing the runner's sudo access. The notes step uses a separate temporary Codex home so it does not reuse version detection's proxy configuration.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | Yes | — | Service name (used in release notes) |
| `prerelease` | boolean | No | `false` | Append `-rc.N` suffix to version |
| `openai-api-key` | secret | Yes | — | OpenAI API key |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `version` | string | Determined version (e.g., `1.2.3` or `1.2.3-rc.5`) |
| `release_notes` | string | AI-generated release notes in markdown |

#### Usage

```yaml
- uses: actions/checkout@v5
  with:
    fetch-depth: 0

- uses: photon-hq/buildspace/.github/blocks/generate-release-info@main
  id: info
  with:
    service-name: my-service
    openai-api-key: ${{ secrets.OPENAI_API_KEY }}

- run: |
    echo "Version: ${{ steps.info.outputs.version }}"
    echo "Notes: ${{ steps.info.outputs.release_notes }}"
```

---

### determine-publish-version

**Path:** `.github/blocks/determine-publish-version/action.yaml`

Standalone action for determining the next semantic version using AI analysis of commits. Lighter-weight alternative to `generate-release-info` when you don't need release notes.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `prerelease` | boolean | No | `false` | Append `-rc.N` suffix to version |
| `openai-api-key` | secret | Yes | — | OpenAI API key |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `version` | string | Determined version (e.g., `1.2.3`) |
| `previous-version` | string | Previous version before this release |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/determine-publish-version@main
  id: version
  with:
    openai-api-key: ${{ secrets.OPENAI_API_KEY }}

- run: echo "Bumping from ${{ steps.version.outputs.previous-version }} to ${{ steps.version.outputs.version }}"
```

---

### create-github-release

**Path:** `.github/blocks/create-github-release/action.yaml`

Creates a GitHub Release with optional artifact attachments.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `version` | string | Yes | — | Version number (e.g., `1.2.3`) |
| `title` | string | Yes | — | Release title |
| `notes` | string | No | `""` | Release notes in markdown |
| `prerelease` | boolean | No | `false` | Mark as prerelease |
| `draft` | boolean | No | `false` | Create as draft |
| `tag-prefix` | string | No | `v` | Prefix for git tag (e.g., `v1.2.3`) |
| `artifact-pattern` | string | No | `""` | Pattern to match artifacts to attach |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `url` | string | URL of the created release |
| `tag` | string | Created tag name (e.g., `v1.2.3`) |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/create-github-release@main
  with:
    version: "1.2.3"
    title: "My Service v1.2.3"
    notes: |
      ## What's New
      - Added awesome feature
    artifact-pattern: "my-binary-*"
```

---

### detect-changed-packages

**Path:** `.github/blocks/detect-changed-packages/action.yaml`

Detects which monorepo packages have changed since the last GitHub Release and returns them in topological (dependency) order. Optionally includes downstream dependents.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `packages` | string | Yes | — | JSON array: `[{"name":"pkg","path":"packages/pkg"}]` |
| `include-dependents` | boolean | No | `false` | Also include packages that depend on changed packages |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `changed` | JSON | Array of changed packages in topological order |
| `has-changes` | boolean | Whether any packages have changes |

#### Usage

```yaml
- uses: actions/checkout@v5
  with:
    fetch-depth: 0

- uses: photon-hq/buildspace/.github/blocks/detect-changed-packages@main
  id: detect
  with:
    packages: '[{"name":"@acme/app","path":"packages/app"},{"name":"@acme/client","path":"packages/client"}]'
    include-dependents: true

- if: steps.detect.outputs.has-changes == 'true'
  run: echo "Changed packages: ${{ steps.detect.outputs.changed }}"
```

---

### bump-npm-version

**Path:** `.github/blocks/bump-npm-version/action.yaml`

Bumps `package.json`, commits, and pushes. Optional `commit-user-name` and
`commit-user-email` inputs configure the Git identity without changing authentication.
Omitting both preserves `photon-release[bot] <photon-release[bot]@users.noreply.github.com>`.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `version` | string | Yes | — | Version to set in `package.json` |
| `working-directory` | string | No | `.` | Directory containing `package.json` |
| `github-token` | secret | Yes | — | GitHub token (fallback) |
| `app-id` | secret | No | `""` | GitHub App ID (for protected branches) |
| `app-private-key` | secret | No | `""` | GitHub App private key |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/bump-npm-version@main
  with:
    version: "1.2.3"
    github-token: ${{ github.token }}
    commit-user-name: "Acme Release Bot"
    commit-user-email: "release@acme.example"
```

The TypeScript service, TypeScript monorepo, Rust service, and Go service workflows
accept the same optional identity inputs. Existing callers need no changes.

---

### bump-monorepo-versions

**Path:** `.github/blocks/bump-monorepo-versions/action.yaml`

Determines versions for all changed monorepo packages using a single AI call, bumps each `package.json`, commits, and pushes.

Use optional `commit-user-name` and `commit-user-email` inputs to change the Git identity for these commits.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `changed-packages` | string | Yes | — | JSON array from `detect-changed-packages` output |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |
| `service-name` | string | Yes | — | Service name for commit messages |
| `prerelease` | boolean | No | `false` | Append `-rc.N` suffix to versions |
| `openai-api-key` | secret | Yes | — | OpenAI API key |
| `github-token` | secret | Yes | — | GitHub token (fallback) |
| `app-id` | secret | No | `""` | GitHub App ID (for protected branches) |
| `app-private-key` | secret | No | `""` | GitHub App private key |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `versions` | JSON | Object mapping package names to new versions |
| `release-notes` | string | Combined AI-generated release notes |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/bump-monorepo-versions@main
  id: bump
  with:
    changed-packages: ${{ steps.detect.outputs.changed }}
    service-name: acme
    openai-api-key: ${{ secrets.OPENAI_API_KEY }}
    github-token: ${{ github.token }}
```

---

### publish-github-packages

**Path:** `.github/blocks/publish-github-packages/action.yaml`

Builds and publishes changed monorepo packages to the GitHub Packages npm registry in dependency order. It authenticates with a GitHub token, validates that every package uses the repository owner's scope, and verifies each published version.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `changed-packages` | string | Yes | — | JSON array of packages in topological order |
| `bun-version` | string | No | `latest` | Bun version |
| `node-version` | string | No | `24` | Node.js version |
| `tag` | string | No | `latest` | Package tag |
| `build-command` | string | No | `bun run build` | Per-package build command (ignored if `root-build-command` is set) |
| `root-build-command` | string | No | `""` | Build once at repo root |
| `dry-run` | boolean | No | `false` | Validate package contents without publishing |
| `github-token` | secret | Yes | — | GitHub token with `packages: write` |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/publish-github-packages@main
  with:
    changed-packages: ${{ steps.detect.outputs.changed }}
    root-build-command: "turbo build"
    github-token: ${{ github.token }}
```

---

### publish-npm-packages

**Path:** `.github/blocks/publish-npm-packages/action.yaml`

Builds and publishes multiple monorepo packages to npm in dependency order. Supports both per-package builds and a single root build command.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `changed-packages` | string | Yes | — | JSON array of packages in topological order |
| `bun-version` | string | No | `latest` | Bun version |
| `node-version` | string | No | `24` | Node.js version |
| `tag` | string | No | `latest` | npm dist-tag |
| `build-command` | string | No | `bun run build` | Per-package build command (ignored if `root-build-command` is set) |
| `root-build-command` | string | No | `""` | Build once at repo root (e.g., `turbo build`) |
| `dry-run` | boolean | No | `false` | Run `npm publish --dry-run` |
| `npm-token` | secret | Yes | — | npm authentication token |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/publish-npm-packages@main
  with:
    changed-packages: ${{ steps.detect.outputs.changed }}
    root-build-command: "turbo build"
    npm-token: ${{ secrets.NPM_TOKEN }}
```

---

### rust-build

**Path:** `.github/blocks/rust-build/action.yaml`

Builds a Rust binary for a specific target platform.

| Target | OS |
|--------|----|
| `x86_64-unknown-linux-gnu` | Linux (x64) |
| `aarch64-apple-darwin` | macOS (ARM64) |
| `x86_64-pc-windows-msvc` | Windows (x64) |

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `binary-name` | string | Yes | — | Name of the binary (from `Cargo.toml`) |
| `binary-path` | string | No | `""` | Path to crate directory |
| `target` | string | Yes | — | Target triple |
| `build-env` | string | No | `""` | Compile-time env vars for `.env` file |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `artifact-name` | string | Name of the built artifact |
| `artifact-path` | string | Path to the artifact file |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/rust-build@main
  with:
    binary-name: my-cli
    target: x86_64-unknown-linux-gnu
```

---

### typescript-build

**Path:** `.github/blocks/typescript-build/action.yaml`

Builds a TypeScript project using Bun.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `bun-version` | string | No | `latest` | Bun version |
| `working-directory` | string | No | `.` | Directory containing `package.json` |
| `build-command` | string | No | `bun run build` | Build command |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/typescript-build@main
  with:
    build-command: "npm run build"
```

---

### typescript-install

**Path:** `.github/blocks/typescript-install/action.yaml`

Run this block **after checkout**; the caller selects the source ref, history
depth and Git credentials. The block reads pnpm's version from the root
`packageManager` field, configures Node and the pnpm store cache, then runs
`pnpm install --frozen-lockfile` even on a cache hit.

The GitHub Packages scope follows the caller's repository owner. Grant
`packages: read` when the lockfile needs private GitHub packages. If it also
needs private packages from buf.build, pass `buf-token`; otherwise omit the
input for a plain frozen install. Only the install step receives registry
credentials. The block has no outputs and runs no build or release command.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `node-version` | string | No | `24` | Node.js version |
| `buf-token` | secret | No | `""` | buf.build read token, used only by install |

#### Usage

```yaml
permissions:
  contents: read
  packages: read

steps:
  - uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10
    with:
      persist-credentials: false
  - uses: photon-hq/buildspace/.github/blocks/typescript-install@<reviewed-commit-sha>
    with:
      buf-token: ${{ secrets.BUF_TOKEN }}
```

The root `packageManager` field remains the source of truth for pnpm. A caller
with more than one lockfile or a non-pnpm install should keep its existing
setup rather than forcing this block into a different repository shape.

---

### sync-crates-version

**Path:** `.github/blocks/sync-crates-version/action.yaml`

Sets a single version across all workspace crates using `cargo-edit`, commits, and pushes.

Use optional `commit-user-name` and `commit-user-email` inputs to change the Git identity for these commits.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `version` | string | Yes | — | Version to set across all crates |
| `commit-changes` | boolean | No | `true` | Whether to commit and push |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |
| `github-token` | secret | Yes | — | GitHub token for pushing |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `updated-crates` | JSON | Array of crate names that were updated |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/sync-crates-version@main
  with:
    version: "1.2.3"
    github-token: ${{ github.token }}
```

---

### update-tap

**Path:** `.github/blocks/update-tap/action.yaml`

Updates a Homebrew formula's version and checksums, then commits and pushes to the tap.
Use optional `commit-user-name` and `commit-user-email` inputs to change the Git identity for that commit.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `formula-name` | string | Yes | — | Name of the formula to update |
| `version` | string | Yes | — | Version to set |
| `tap-repo` | string | Yes | — | Homebrew tap repository |
| `app-id` | secret | Yes | — | GitHub App ID with access to the tap |
| `app-private-key` | secret | Yes | — | GitHub App private key |
| `commit-user-name` | string | No | `photon-release[bot]` | Git user name for release commits |
| `commit-user-email` | string | No | `photon-release[bot]@users.noreply.github.com` | Git user email for release commits |

---

### publish-crates

**Path:** `.github/blocks/publish-crates/action.yaml`

Publishes workspace crates to crates.io in dependency order with retry logic and rate limit handling.

> **Order matters.** List dependencies before dependents.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `crates` | string | Yes | — | JSON array of crate paths in publish order |
| `dry-run` | boolean | No | `false` | Run `cargo publish --dry-run` |
| `cargo-registry-token` | secret | Yes | — | crates.io API token |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/publish-crates@main
  with:
    crates: '["crates/shared", "crates/client"]'
    cargo-registry-token: ${{ secrets.CARGO_REGISTRY_TOKEN }}
```

---

### publish-npm

**Path:** `.github/blocks/publish-npm/action.yaml`

Publishes a single package to npm (installs dependencies, builds, publishes). Tries npm OIDC Trusted Publishing first (when the calling job has `id-token: write`), then falls back to token-based publishing with `npm-token`.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `bun-version` | string | No | `latest` | Bun version |
| `node-version` | string | No | `24` | Node.js version |
| `working-directory` | string | No | `.` | Directory containing `package.json` |
| `build-command` | string | No | `bun run build` | Build command |
| `tag` | string | No | `latest` | npm dist-tag |
| `dry-run` | boolean | No | `false` | Run `npm publish --dry-run` |
| `publish-command` | string | No | `npm publish` | Publisher command; registry, tag, access, and dry-run flags are appended |
| `npm-token` | secret | No | — | npm token; used only as a fallback when OIDC Trusted Publishing is unavailable or fails |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/publish-npm@main
  with:
    build-command: "npm run build"
    npm-token: ${{ secrets.NPM_TOKEN }}
```

#### Publishing modes

1. **OIDC Trusted Publishing (preferred):** when the calling job has `id-token: write`, the action publishes tokenlessly with provenance. Requires a configured [trusted publisher](https://docs.npmjs.com/trusted-publishers) for the package on npmjs.com and npm ≥ 11.5.1 on the runner.
2. **Token fallback:** if OIDC is unavailable (no `id-token: write`) or fails, the action publishes with `npm-token`. This is the default behavior today — keep providing `NPM_TOKEN` so publishing works until OIDC is fully set up.

---

### publish-github-package

**Path:** `.github/blocks/publish-github-package/action.yaml`

Builds and publishes one owner-scoped npm package to GitHub Packages. It uses an explicit registry flag so a package can be published to npmjs.org and GitHub Packages in the same release even when `publishConfig.registry` is present, then verifies the exact version is visible.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `bun-version` | string | No | `latest` | Bun version |
| `node-version` | string | No | `24` | Node.js version |
| `working-directory` | string | No | `.` | Directory containing `package.json` |
| `build-command` | string | No | `bun run build` | Build command |
| `tag` | string | No | `latest` | Package tag |
| `dry-run` | boolean | No | `false` | Validate package contents without publishing |
| `publish-command` | string | No | `npm publish` | Publisher command; registry, tag, and dry-run flags are appended |
| `github-token` | secret | Yes | — | GitHub token with `packages: write` |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/publish-github-package@main
  with:
    build-command: "npm run build"
    github-token: ${{ github.token }}
```

---

### comment-on-pr

**Path:** `.github/blocks/comment-on-pr/action.yaml`

Posts, updates, or removes a marked comment on a pull request. With a
`comment-key`, it searches every comment page and updates the first matching
comment. Other markers and later duplicates remain unchanged. Without a pull
request payload, it skips without making API calls.
Without a key, the default `present` state creates an unmarked comment.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `message` | string | No | `""` | Comment body for the default `present` state (markdown supported) |
| `comment-key` | string | No | `""` | Unique key to find and update an existing comment |
| `state` | string | No | `present` | `present` creates or updates; `absent` removes the first matching comment and requires a nonempty key |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/comment-on-pr@main
  with:
    comment-key: my-build-status
    message: |
      ## Build Status
      All checks passed for commit ${{ github.sha }}
```

---

### report-failure

**Path:** `.github/blocks/report-failure/action.yaml`

Raises an alert: opens one GitHub issue per alert title in the alert repository, assigned to the alert's owners, or updates the open one, and posts the same alert to a Slack incoming webhook. With `outcome: success` it closes the open alert issue instead. The issue carries the `label` input (`workflow-failure` by default), a label the block creates or updates. Only an open issue with that label whose title matches exactly is reused, so a closed issue or a similar title gets a new issue. The block looks through the 500 newest open issues with the label, so in a repository with more than that open, an older matching issue is missed and a new one is opened. The issue text names the title, the calling workflow and event, the run URL and the details; the Slack message names the title, the calling repository, the run URL and the details. For an alert that is not a workflow failure, such as an overdue pull request, `message` replaces the title line: the issue text becomes the message, the calling workflow and event and the run URL, then the details, and the Slack message becomes the message and the details.

The block opens a new issue, then assigns it to the `assignees` input. If GitHub refuses an assignee, for example a login that can't be assigned in the alert repository, the block logs a warning and the issue stays unassigned, so the alert is neither lost nor opened twice. A repeat neither comments nor assigns: GitHub notifies everyone subscribed to an issue, its assignees included, of each new comment, and it sends no notification when an issue's text is edited. So a repeat rewrites one section at the end of the issue text, with the number of repeats and the latest run, and only the first failure notifies anyone. Only the latest repeat's run stays in the issue; the workflow's run history has the others. Keep `@mentions` out of `details` and `message`: a mention added by an edit does notify. The block writes any `<!-- report-failure:` in the title, `message` or `details` as `<!-- report-failure (quoted):`, so caller text can't be taken for that section. The Slack message goes out on every failure. A caller that raises an alert only when what it reports changed, so that each alert is news, sets `notify-repeats: true`: each later alert is then a comment on the open issue, which notifies its subscribers.

With `outcome: success`, run from a step or job that passes, the block closes every open issue with the same title and label (two runs that failed at once can have opened two), each with a comment naming the passing run, and posts nothing to Slack; when no such issue is open it changes nothing. It creates no label then. Any `outcome` other than `failure` or `success`, or `notify-repeats` other than `true` or `false` (both checked case-sensitively), fails the block's first step, before any GitHub call, and posts nothing to Slack. One step that runs on both outcomes and passes the job's status as `outcome`, as in the usage below, states the title once, so the issue a failure opens is the one a later passing run closes. Report `success` only from a run that did the work that failed and passed it: a run whose work was skipped, or found nothing to do, proves nothing, so its condition should skip the block.

A GitHub or Slack error fails the block; Slack still gets the alert when the GitHub step fails. The webhook URL reaches `curl` on standard input, never as an argument. It needs `gh`, `jq` and `curl`, which GitHub-hosted runners provide, and no checkout.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `token` | secret | Yes | — | Token that can create, edit and close issues and labels in the alert repository (`issues: write`) |
| `repository` | string | Yes | — | Repository (`owner/name`) that receives the issue |
| `title` | string | Yes | — | Stable issue title; later alerts with the same title update the open issue |
| `details` | string | No | `""` | Extra text for the issue and the Slack message, such as a pull request link |
| `label` | string | No | `workflow-failure` | Label that marks alert issues; only an open issue with this label is reused |
| `message` | string | No | `""` | Sentence for an alert that is not a workflow failure; replaces the title line in the issue and the Slack message |
| `assignees` | string | No | `""` | Comma-separated GitHub logins assigned to a new alert issue; spaces and empty entries are ignored, and if GitHub refuses them, the issue stays unassigned |
| `outcome` | string | No | `failure` | `failure` raises the alert; `success` closes the open alert issue with this title, naming the run, and posts nothing to Slack |
| `notify-repeats` | string | No | `false` | `true` comments on the open issue for each later alert, which notifies its subscribers; `false` updates the issue text without notifying anyone |
| `slack-webhook-url` | secret | No | `""` | Slack incoming-webhook URL; Slack is skipped when it is empty |

#### Usage

```yaml
- name: Open, update or close the alert issue
  if: ${{ !cancelled() }}
  uses: photon-hq/buildspace/.github/blocks/report-failure@<buildspace-commit-sha>
  with:
    token: ${{ github.token }}
    repository: ${{ github.repository }}
    title: Staging publish failed
    details: Pull request ${{ github.event.pull_request.html_url }}
    assignees: octocat
    outcome: ${{ job.status == 'success' && 'success' || 'failure' }}
    slack-webhook-url: ${{ secrets.ALERTS_SLACK_WEBHOOK_URL }}
```

In a job of its own after the job it reports on, gate the job on a failure or on that job's success, and take the outcome from its result, so a run that skipped the job reports nothing:

```yaml
report:
  needs: publish
  if: ${{ !cancelled() && (failure() || needs.publish.result == 'success') }}
  runs-on: ubuntu-latest
  permissions:
    issues: write
  steps:
    - uses: photon-hq/buildspace/.github/blocks/report-failure@<buildspace-commit-sha>
      with:
        token: ${{ github.token }}
        repository: ${{ github.repository }}
        title: Staging publish failed
        assignees: octocat
        outcome: ${{ needs.publish.result == 'success' && 'success' || 'failure' }}
```

#### Concurrent failures

The block looks for the open issue and then opens one, and it can't lock across runs. So two runs that fail at the same moment with the same title can both find no open issue and open two. If a caller's runs can fail at the same time, report from a job whose `concurrency` group is keyed on the title, with `queue: max`, which keeps up to 100 pending jobs: the reports then run one at a time, and each later one updates the issue the first one opened. If two issues were opened anyway, a failure updates the newest, and a recovery closes both. Without `queue: max`, GitHub keeps only one pending job per group and cancels the others, and their alerts are lost. A concurrency group covers one repository, so it doesn't serialize reports that several repositories send to the same alert repository.

```yaml
report-failure:
  needs: publish
  if: failure()
  runs-on: ubuntu-latest
  permissions:
    issues: write
  concurrency:
    group: report-failure-staging-publish-failed
    cancel-in-progress: false
    queue: max
  steps:
    - uses: photon-hq/buildspace/.github/blocks/report-failure@<buildspace-commit-sha>
      with:
        token: ${{ github.token }}
        repository: ${{ github.repository }}
        title: Staging publish failed
        slack-webhook-url: ${{ secrets.ALERTS_SLACK_WEBHOOK_URL }}
```

---

### update-docs

**Path:** `.github/blocks/update-docs/action.yaml`

Uses [Claude Code](https://github.com/anthropics/claude-code) to analyze release changes and submit a PR to a documentation repository. Clones the docs repo, runs the Claude Code CLI to identify and make documentation updates, then creates a PR if changes were made. Expects a pre-generated `github-token` with write access to the docs repo (the `update-docs` workflow generates this token from the caller-provided App secrets).

Authored guide updates follow the target repository's existing rules without an added directory allowlist. Generated references stay with their declared producers. The action keeps pnpm's normal CI installation behavior and instructs the generator to run the repository's current checks.

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | No | Repository name | Name of the service that was released |
| `version` | string | Yes | — | The released version (e.g., `1.2.3`) |
| `release-tag` | string | Yes | — | The raw release tag (e.g., `v1.2.3`). Used for linking back to the release. |
| `release-notes` | string | Yes | — | Release notes markdown from the release |
| `changes-diff` | string | Yes | — | Git diff of changes in this release |
| `docs-path` | string | Yes | — | Documentation focus hint; existing target-repository rules determine edit scope and page placement |
| `docs-repo` | string | No | `photon-hq/docs` | Target docs repository (`owner/repo`) |
| `docs-branch` | string | No | `main` | Base branch of the docs repo |
| `anthropic-api-key` | secret | Yes | — | Anthropic API key for Claude Code |
| `github-token` | secret | Yes | — | GitHub token with write access to the docs repo |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `pr-url` | string | URL of the created PR (empty if no changes needed) |
| `has-changes` | string | `'true'` or `'false'` whether docs updates were generated |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/update-docs@main
  with:
    version: '1.2.3'
    release-tag: 'v1.2.3'
    release-notes: 'Added new feature X'
    changes-diff: ${{ steps.diff.outputs.diff }}
    docs-path: advanced-kits/imessage
    anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    github-token: ${{ steps.app-token.outputs.token }}
```

### update-skills

**Path:** `.github/blocks/update-skills/action.yaml`

Uses [Claude Code](https://github.com/anthropics/claude-code) to analyze release changes and submit a PR to a skills repository. Clones the skills repo, runs the Claude Code CLI to identify and update relevant `SKILL.md` files, then creates a PR if changes were made. Expects a pre-generated `github-token` with write access to the skills repo (the `update-skills` workflow generates this token from the caller-provided App secrets).

#### Inputs

| Input | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `service-name` | string | No | Repository name | Name of the service that was released |
| `version` | string | Yes | — | The released version (e.g., `1.2.3`) |
| `release-tag` | string | Yes | — | The raw release tag (e.g., `v1.2.3`). Used for linking back to the release. |
| `release-notes` | string | Yes | — | Release notes markdown from the release |
| `changes-diff` | string | Yes | — | Git diff of changes in this release |
| `skills-path` | string | Yes | — | Path within the skills repo this service maps to (e.g., `skills/buildspace-ci-cd` or `skills/imessage`) |
| `skills-repo` | string | No | `photon-hq/skills` | Target skills repository (`owner/repo`) |
| `skills-branch` | string | No | `main` | Base branch of the skills repo |
| `anthropic-api-key` | secret | Yes | — | Anthropic API key for Claude Code |
| `github-token` | secret | Yes | — | GitHub token with write access to the skills repo |

#### Outputs

| Output | Type | Description |
|--------|------|-------------|
| `pr-url` | string | URL of the created PR (empty if no changes needed) |
| `has-changes` | string | `'true'` or `'false'` whether skills updates were generated |

#### Usage

```yaml
- uses: photon-hq/buildspace/.github/blocks/update-skills@main
  with:
    version: '1.2.3'
    release-tag: 'v1.2.3'
    release-notes: 'Added new feature X'
    changes-diff: ${{ steps.diff.outputs.diff }}
    skills-path: skills/my-service
    anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    github-token: ${{ steps.app-token.outputs.token }}
```

</details>

---

## Primitives

The [primitive catalog](.github/primitives/README.md) documents each action's inputs, outputs, prerequisites, and side effects. These actions do not check out source, install toolchains or dependencies, choose release channels, mint tokens, or approve a release.

| Primitive | One responsibility |
|-----------|--------------------|
| `cargo-build` | Compile one Rust binary |
| `go-build` | Compile one Go binary |
| `swift-build` | Compile one Swift executable product, or the whole package |
| `stage-file` | Copy one file to an explicit destination |
| `pkgbuild` | Build one unsigned macOS installer from a prepared root |
| `npm-package-info` | Read a package's name and version |
| `npm-publish` | Run one npm-compatible publication |
| `wait-npm-version` | Wait for an exact package version to be visible |
| `cargo-publish` | Run one Cargo publication |
| `git-stage` | Stage explicit Git pathspecs |
| `git-commit` | Commit the existing Git index |
| `git-push` | Push without staging, committing, fetching, or rebasing |

For example, compilation does not require packaging or publishing:

```yaml
- uses: actions/checkout@v4
- uses: actions/setup-go@v5
  with:
    go-version: stable
- id: compile
  uses: photon-hq/buildspace/.github/primitives/go-build@<buildspace-commit-sha>
  with:
    output: bin/worker
    goos: linux
    goarch: amd64
- id: artifact
  uses: photon-hq/buildspace/.github/primitives/stage-file@<buildspace-commit-sha>
  with:
    source: ${{ steps.compile.outputs.binary-path }}
    destination: artifacts/worker-linux-amd64
    executable: 'true'
```

Replace both placeholders with the same full Buildspace commit SHA. Uploading the file is a separate step, using `steps.artifact.outputs.path` with `actions/upload-artifact` if needed.

The refactored build, publication, and Git mutation recipes use GitHub's [`$/` self-repository references](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#example-using-an-action-in-the-same-repository-as-the-workflow-at-the-running-commit-recommended). Nested actions resolve to the recipe's own commit, not the caller's checkout or a floating `@main`. These references require GitHub.com; GitHub Enterprise Server does not support them. Native primitives use the runner's Node 24 action runtime and do not change the caller's Node version.

The stage/promote workflows still enforce their existing provenance, approval, and credential boundaries. Raw publication primitives are not a replacement for those checks. Release gates, environments, and credential scope belong to the composing workflow.

## Architecture

```
buildspace/
├── .github/
│   ├── blocks/                        # Composite actions (building blocks)
│   │   ├── bump-monorepo-versions/    # AI version bump for monorepos
│   │   ├── check-pr-label/            # Generic inspection; retained for compatibility callers
│   │   ├── check-readme/              # AI README freshness check
│   │   ├── comment-on-pr/             # Post/update PR comments
│   │   ├── create-github-release/     # GitHub Release creation
│   │   ├── detect-changed-packages/   # Monorepo change detection + topo-sort
│   │   ├── determine-publish-version/ # AI version detection (standalone)
│   │   ├── generate-release-info/     # AI version + release notes
│   │   ├── go-build/                  # Go cross-compilation
│   │   ├── publish-crates/            # crates.io publishing
│   │   ├── publish-github-package/     # GitHub Packages publishing (single package)
│   │   ├── publish-github-packages/    # GitHub Packages publishing (monorepo, ordered)
│   │   ├── publish-npm/               # npm publishing (single package)
│   │   ├── publish-npm-packages/      # npm publishing (monorepo, ordered)
│   │   ├── report-failure/            # Alert issue and Slack post
│   │   ├── rust-build/                # Cross-platform Rust builds
│   │   ├── swift-build/               # Swift binary builds
│   │   ├── swift-pkg/                 # macOS .pkg creation
│   │   ├── swift-stage-package/       # One swift-stage channel's .pkg
│   │   ├── sync-crates-version/       # Workspace version sync
│   │   ├── typescript-install/        # Node/pnpm setup and frozen install
│   │   ├── typescript-build/          # TypeScript builds
│   │   ├── validate-image-source/     # Main/hotfix source identity policy
│   │   ├── update-docs/               # AI docs update via Claude Code
│   │   └── update-skills/             # AI skills update via Claude Code
│   │
│   ├── primitives/                    # Single-operation actions, shared by recipes
│   │   ├── cargo-build/               # Compile a Rust binary
│   │   ├── go-build/                  # Compile a Go binary
│   │   ├── swift-build/               # Compile a Swift product
│   │   ├── stage-file/                # Copy one artifact
│   │   ├── pkgbuild/                  # Package a prepared macOS install root
│   │   ├── npm-package-info/          # Read package identity
│   │   ├── npm-publish/               # Publish once, without auth fallback policy
│   │   ├── wait-npm-version/          # Read exact registry visibility
│   │   ├── cargo-publish/             # Publish one crate
│   │   ├── git-stage/                 # Stage explicit pathspecs
│   │   ├── git-commit/                # Commit an existing index
│   │   └── git-push/                  # Push with caller-selected Git policy
│   │
│   ├── package-release/              # Stage/promote versioning, manifests, and publishers
│   └── workflows/                     # Reusable workflows (full pipelines)
│       ├── check-readme.yaml          # AI README freshness check (PR)
│       ├── package-stage.yml          # Stage packages and their production candidates
│       ├── package-promote.yml        # Promote stored package candidates after approval
│       ├── swift-stage.yml            # Stage Swift packages or libraries
│       ├── swift-promote.yml          # Promote Swift candidates; optional Jamf delivery
│       ├── go-service-release.yaml    # Compatibility: direct Go releases
│       ├── rust-service-release.yaml  # Compatibility: direct Rust releases
│       ├── pkg-release.yml             # Compatibility: payload-only .pkg release
│       ├── pkg-release-pr.yml         # .pkg PR build (no binary)
│       ├── swift-pkg-pr.yml           # Swift .pkg build on every PR commit
│       ├── swift-release.yml          # Compatibility: direct Swift .pkg releases
│       ├── typescript-monorepo-release.yaml  # Compatibility: independent package releases
│       ├── typescript-service-release.yaml   # Compatibility: direct TS releases
│       ├── update-docs.yaml                  # AI docs update on release
│       └── update-skills.yaml                # AI skills update on release
```

---

## Contributing

1. Create a feature branch from `main`
2. Make your changes
3. Test locally or in a test repository
4. Open a PR with a clear description
5. Merge approved changes to `main`; BuildSpace itself requires no release label

Run the release-workflow tests from the repository root:

```bash
npm ci --prefix .github/blocks/check-production-dependencies --ignore-scripts --no-audit --no-fund
npm ci --prefix .github/package-release --ignore-scripts --no-audit --no-fund
node --test test/*.test.mjs .github/blocks/check-production-dependencies/*.test.mjs
python3 -m unittest discover -s test
```

Python tests require PyYAML 6.0.3. To test a package or Swift staging workflow
without publishing, use its `dry-run: true` mode:

```yaml
with:
  dry-run: true
```

Point the staging call to your branch while testing:

```yaml
uses: photon-hq/buildspace/.github/workflows/package-stage.yml@your-branch
```

Legacy publisher `dry-run` flags do not prevent every write: version commits
and GitHub Releases can still occur. Do not use them as a substitute for a
modern staging dry run.

---

## License

Apache-2.0 © [Photon](https://github.com/photon-hq)
