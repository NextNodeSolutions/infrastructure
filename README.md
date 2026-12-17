# NextNode infrastructure

Central checks and deployments for NextNode repositories live here. `Checks` verifies pull requests. `Deploy plan` shows what a merge would deploy. `Deploy` releases Workers from the default branch after a merge. A repository that publishes npm packages calls the shared `publish-npm.yml` workflow from its own `.github/workflows/deploy.yml` so npm sees the package repository's GitHub identity.

The repository has two parts: workflow files under [.github/workflows](.github/workflows) that define triggers, permissions, concurrency, jobs, and pinned actions; and a TypeScript program under `src/` that makes every decision. Each job checks out the program at the workflow file's own commit and runs it directly with Node, with no build step. The workflows list no repositories, packages, checks, or deployments: the program reads the repository it runs in, so the same files serve a single package, a pnpm workspace, and a repository with no JavaScript at all.

## What the checks do

```mermaid
stateDiagram-v2
    [*] --> Discover
    Discover --> Done: neither checks declaration exists
    Discover --> Refused: manifest incomplete
    Discover --> Fast: checks declared
    state Fast {
        direction LR
        Security: Security audit
        Quality: lint, format, type-check, unit tests
        Ready: Ready for review (when merge checks exist)
    }
    Fast --> Build: applicable security and quality checks passed, build declared
    Ready --> Merge: pull request is ready for review
    Ready --> Blocked: pull request is a draft
    Merge --> Done: every check and build passed
    Merge --> Failed: a merge check failed
    Build --> Done: built and no failed checks
    Build --> Failed: build failed
    Fast --> Failed: security or code quality failed
    Blocked --> Ready: mark ready, then re-run failed jobs
    Refused --> [*]
    Failed --> [*]
    Done --> [*]
```

1. **Discover** checks out the project with full history, reads the root checks declaration, selects the packages a change reaches in a workspace, and emits three check matrices — `security` (the security audit), `quality` (fast code-quality scripts), and `merge` (slow merge-gate scripts, including workspace-root repository-wide checks) — plus `build`. Its summary states what was selected, why, which checks wait for ready for review, and which revision of the program decided.
2. **Security** and **Code quality** run on every push, including draft pull requests, in parallel as separate pull request statuses. One failure does not stop sibling checks.
3. **Build** runs after `Security` and `Code quality` pass, when a build is declared. Workspace builds run in dependency order.
4. **Ready for review** and **Merge checks** (`test:integration`, `test:e2e`, `proof:check`): whenever the run selects at least one merge check, `Ready for review` checks the pull request's live draft state through the GitHub API before the merge matrix starts. On a draft pull request, it fails and skips the merge checks so the draft run cannot satisfy the ruleset once the pull request is marked ready (GitHub ruleset-required workflows run only on `opened`, `synchronize`, and `reopened`, never on `ready_for_review`). Once the pull request is marked ready for review, re-running the failed jobs of that run — or pushing a new commit — passes `Ready for review` and runs the merge checks without re-running already-green fast checks. On every push to a ready pull request, merge checks run and block merge on failure.
5. The ruleset reads the run's conclusion: a failed check, build, or draft gate blocks merge, and a repository without either checks declaration has no `Checks` gate to satisfy beyond discovery.

A newer push to a pull request cancels the run in progress. A run invoked via `workflow_call` keeps its caller's lifecycle and is not cancelled; callers must grant `contents: read` and `pull-requests: read` (GitHub validates reusable workflow job permissions before any job starts). Details on job structure, graph selection, and failure outcomes are in [docs/architecture.md](docs/architecture.md).

## What a deployment does

```mermaid
stateDiagram-v2
    state "Refused, nothing changed" as Refused
    state "Failed, the last success stays the baseline" as Failed
    [*] --> Merged: a pull request merges into the default branch
    Merged --> Discover: the push runs the repository's deploy.yml
    Discover --> Done: no nextnode.toml, or nothing changed since the last deployment
    Discover --> Refused: a nextnode.toml is invalid
    Discover --> Build: at least one deployable to deploy
    state Build {
        direction LR
        BuildOne: one job per deployable, in parallel
    }
    Build --> Release
    state Release {
        direction LR
        ReleaseOne: one job per deployable, in parallel
    }
    Release --> Serving: uploaded and answering, or published
    Release --> Refused: a name or a hostname belongs to something else
    Release --> Failed: a step failed
    Failed --> Discover: a fix merges, or the failed jobs run again
    Serving --> [*]
    Done --> [*]
    Refused --> [*]
```

1. A merge pushes to the default branch, which runs the repository's `.github/workflows/deploy.yml`: the one workflow file a repository that deploys carries, written by the program and calling this repository's `deploy.yml` and `publish-npm.yml`.
2. **Discover** reads each `nextnode.toml`, compares Workers against their last verified successful GitHub deployment, and checks npm for each declared package version. Its summary explains every decision.
3. **Build** installs, builds, and bundles or packs each selected deployable on its own runner and uploads plain files.
4. **Release** verifies the push to the default branch, its live tip, committed declaration, and plain-file artifact before requesting any credential. For a Worker, it reserves resource names, provisions missing D1 databases and R2 buckets, applies migrations, uploads the bundle, verifies production health, and rolls back automatically if health fails. For an npm package, it verifies the packed tarball, exchanges GitHub OIDC identity for a single-package npm token, signs Sigstore provenance for public repositories, and publishes. It is the only job that deploys and it runs nothing of the project.
5. Each deployable's GitHub environment records what serves with its URL. Failures keep the last successful deployment as the baseline so the next run catches up.

On pull requests into the default branch, `Deploy plan` previews the same selection before merge and refuses a `deploy.yml` that differs from the platform's caller. The full deployment lifecycle, trust boundaries, and failure handling are in [docs/deployment.md](docs/deployment.md).

## What a project declares

JavaScript repositories declare their checks in the root `package.json`. A missing or invalid field refuses Discover with an annotation on `package.json` before any job installs dependencies.

| Field            | Read as                                                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packageManager` | The exact pnpm version, as `pnpm@X.Y.Z` (an optional integrity hash suffix is accepted). Installs run frozen to `pnpm-lock.yaml`.                                                            |
| `engines.node`   | The Node major (the first number in the range) installed by check and build jobs. Must be a major that supports Node type stripping; see [src/domain/toolchain.ts](src/domain/toolchain.ts). |
| `scripts`        | The declared checks. Only scripts present in the catalogue below run; an absent script is simply not a check.                                                                                |

Known scripts and the pull request status each produces (catalogue in [src/domain/checks.ts](src/domain/checks.ts)):

| Script             | Status            | When it runs                                            |
| ------------------ | ----------------- | ------------------------------------------------------- |
| `lint`             | Lint              | Every push, including draft                             |
| `format:check`     | Format            | Every push, including draft                             |
| `type-check`       | TypeScript        | Every push, including draft                             |
| `test:unit`        | Unit tests        | Every push, including draft                             |
| `test:integration` | Integration tests | Ready for review (blocks merge)                         |
| `test:e2e`         | End-to-end tests  | Ready for review (blocks merge)                         |
| `proof:check`      | Proofs            | Ready for review (blocks merge)                         |
| `build`            | Build             | Every push, after security and code quality checks pass |

Both single-package repositories and pnpm workspaces are supported. In a workspace, each package declares its own checks and its status carries the package name, such as `Lint (@scope/name)`. Workspace root scripts are not run as checks except for repository-wide checks marked in the catalogue (`proof:check`), which run once from the root on every pull request in addition to any package-level declarations.

### Checks for repositories without `package.json`

Add `nextnode-checks.json` at the repository root and declare the checks that apply. The schema lives in [src/domain/repo-checks.ts](src/domain/repo-checks.ts). Paths are relative to the repository root and must resolve inside it.

| Field                            | What it enables                                                                                                              |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `cargo.checks`                   | Cargo format (`fmt`), Clippy (`clippy`), and tests (`test`). Cargo requires a committed `Cargo.lock`.                        |
| `cargo.build`                    | A locked Cargo release build after code quality passes.                                                                      |
| `bend.version` and `bend.script` | A shell script that verifies the Bend proofs with a [pinned Bend release](src/domain/bend-cli.ts). Runs at Ready for review. |
| `python.unittest`                | Python's standard-library unittest discovery in the listed directories.                                                      |
| `shellcheck.files`               | ShellCheck on the listed scripts.                                                                                            |

## What the platform runs for pnpm repositories

Platform-required checks depend on nothing a project declares and cannot be disabled or weakened by project configuration.

| Check          | What runs                                                                              | Fails when                                               |
| -------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Security audit | `pnpm audit --audit-level high` on a copy of `pnpm-lock.yaml` outside the project tree | A dependency has a known advisory rated high or critical |

Fix a failing audit in the repository by updating the dependency or forcing a patched version with a pnpm override. The audit ignores any project `pnpm.auditConfig` or `.npmrc`, so a newly published advisory turns pull requests red immediately because the default branch carries the same vulnerability.

## Declaring a deployable

A project declares deployments with `nextnode.toml` at its root (single package) or beside each deployable package's `package.json` (workspace):

```toml
main = "src/worker.ts"
compatibility_date = "2026-11-01"

[[d1_databases]]
binding = "DB"

[environments.production]
domain = "api.example.com"
```

Worker keys follow Wrangler's schema, so the same file works for local development (`wrangler dev --config nextnode.toml`, `wrangler types --config nextnode.toml`). A file never names a Worker, account, database, or bucket: the platform derives every resource name from the repository and package. A file containing `[package]` publishes the package beside it to npm instead. Every accepted key is documented in [docs/nextnode-toml.md](docs/nextnode-toml.md).

## Quickstart

Organization repositories that deploy carry `.github/workflows/deploy.yml`. External repositories use `.github/workflows/nextnode.yml` for both pull requests and releases.

### Project repository

1. Declare the checks in the root `package.json` or `nextnode-checks.json`, as described above.
2. To deploy, add `nextnode.toml` at the repository root (single package) or beside each deployable workspace package's `package.json`, and `.github/workflows/deploy.yml` with the exact text the `Deploy plan` summary shows. See [docs/nextnode-toml.md](docs/nextnode-toml.md) and [docs/deployment.md](docs/deployment.md#per-repository).
3. For npm packages, set the package `repository` field and run `pnpm setup-npm <path-to-project-checkout>` from a checkout of this repository with dependencies installed before the first publishing merge. See [docs/deployment.md](docs/deployment.md#setting-up-npm).

### Organization

1. Confirm the organization prerequisites (rulesets and, for Worker releases, the `NEXTNODE_DEPLOY_*` organization variables and secret) in [docs/deployment.md](docs/deployment.md#setting-up-a-repository).
2. The `Checks` and `Deploy plan` rulesets target every repository of the organization, so a repository needs no enrolment. An organization owner commits its `deploy.yml`, which the push ruleset on `.github/workflows/**` keeps out of everyone else's reach; the merge that brings it to the default branch deploys.

### External repositories

Generate the caller with `pnpm --silent setup-external --print-workflow`. Use `pnpm setup-external <checkout>` to validate committed configuration and print the Tailscale WIF and Infisical OIDC or GitHub Actions secrets setup. See the [external repository runbook](docs/deployment.md#external-repositories).

## Where to look

| Question                                                                               | Source of truth                                                                                                                                                            |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which scripts run as checks, audit isolation, and how workspace selection works        | [docs/architecture.md](docs/architecture.md), [src/domain/checks.ts](src/domain/checks.ts), [src/domain/selection.ts](src/domain/selection.ts)                             |
| What `nextnode.toml` accepts, supported surface, and derived names                     | [docs/nextnode-toml.md](docs/nextnode-toml.md), [src/domain/nextnode-toml.ts](src/domain/nextnode-toml.ts), [src/domain/nextnode-worker.ts](src/domain/nextnode-worker.ts) |
| Deployment lifecycle, onboarding, trust boundaries, evidence, rollbacks, and npm setup | [docs/deployment.md](docs/deployment.md), [src/domain/release-failure.ts](src/domain/release-failure.ts), [src/domain/platform.ts](src/domain/platform.ts)                 |
| Workflow triggers, job permissions, and CLI entry points                               | [.github/workflows](.github/workflows), [src/cli.ts](src/cli.ts), [src/main.ts](src/main.ts), [src/setup-npm.ts](src/setup-npm.ts)                                         |
| Guarantees, architecture rules, local verification, and security probes for this repo  | [AGENTS.md](AGENTS.md)                                                                                                                                                     |
