# NextNode infrastructure

The checks and deployments of NextNode projects run here. `Checks` verifies a pull request. `Deploy plan` says what its merge would deploy. `Deploy` deploys the default branch after the merge. A package repository calls the shared `publish-npm.yml` from its own `deploy.yml` so npm sees the package repository's GitHub identity.

The repository is two things. Workflow files that say when a run starts, which jobs exist and what each may touch. And a TypeScript program that makes every decision: what the project declares, what the platform runs in every repository, which packages a change reaches, which command a check runs, what a merge deploys and where. Each job fetches the program at the workflow's own commit and runs it with Node, with no build. The workflows carry no list of projects, packages, checks or deployments: the program reads the repository it runs in, so the same files serve a single package, a pnpm workspace with many packages, and a repository that holds no JavaScript at all.

## What the checks do

```mermaid
stateDiagram-v2
    [*] --> Discover
    Discover --> Done: no package.json
    Discover --> Refused: manifest incomplete
    Discover --> Checks: a package.json
    state Checks {
        direction LR
        Check: one job per package and script, and one for the audit
    }
    Checks --> Build: every check passed and a package declares build
    Checks --> Done: every check passed, no build
    Checks --> Failed: a check failed
    Build --> Done: built
    Build --> Failed: build failed
    Refused --> [*]
    Failed --> [*]
    Done --> [*]
```

1. **Discover** checks out the project with full history, reads the root `package.json`, decides which packages are concerned, and emits one matrix entry per package and declared script, one per check the workspace root declares for the whole repository, and one for the security audit. Its job summary says what was selected and why, and names the revision of the program that decided.
2. **Check** runs each matrix entry as its own job, in parallel, each reported as its own status on the pull request. One failure never stops the others.
3. **Build** runs once every check passed, for the selected packages that declare a `build` script, in dependency order.
4. The run's conclusion is what the ruleset reads: a failed check or build blocks the merge, a repository without a `package.json` merges freely.

A new push to the pull request cancels the run in progress. A run another workflow started, such as a release, keeps that workflow's event and is not cancelled. How each job works, which packages a change selects and what a failure leaves are in [docs/architecture.md](docs/architecture.md).

## What a deployment does

```mermaid
stateDiagram-v2
    state "Refused, nothing changed" as Refused
    state "Failed, the last success stays the baseline" as Failed
    [*] --> Merged: a pull request merges into the default branch
    Merged --> Discover: the standing pull request moves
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

1. A merge moves the head of the **standing pull request**, the one pull request each repository keeps open from its default branch into a branch that never moves. A ruleset requires `Deploy` there, so the merge starts the run.
2. **Discover** reads each `nextnode.toml`. It checks npm for the declared package versions and compares Workers with their last successful deployment. Its summary gives the reason for each decision.
3. **Build** installs, builds and bundles each selected deployable on its own runner, and leaves plain files.
4. **Release** takes those files and deploys them: it creates the databases and buckets the file binds, applies the migrations, uploads the Worker, waits for it to answer, and rolls back to the previous version if health fails, or publishes the package. It is the only job that holds credentials and it runs nothing of the project.
5. GitHub's environment of each deployable records what serves, with its address. A failure says its cause and the next action, and the next run deploys everything since the last success.

On a pull request, `Deploy plan` shows the same selection before the merge. Why deployments run on a pull request, what each job holds and what each failure leaves are in [docs/deployment.md](docs/deployment.md).

## What a project declares

Everything the checks need comes from the project's root `package.json`. A missing field refuses the run with an annotation that names the field, before any job installs anything.

| Field            | Read as                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packageManager` | The exact pnpm version, as `pnpm@X.Y.Z`. The install is frozen to the lockfile.                                                                                                 |
| `engines.node`   | The Node major, the first number of the range, which the check jobs install. A major too old for Node to strip types is refused, and the refusal names the lowest one accepted. |
| `scripts`        | The checks. A script that exists runs, a script that does not exist is not a check.                                                                                             |

The scripts the workflow knows, and the status each one produces on the pull request:

| Script             | Status                          |
| ------------------ | ------------------------------- |
| `lint`             | Lint                            |
| `format:check`     | Format                          |
| `type-check`       | TypeScript                      |
| `test:unit`        | Unit tests                      |
| `test:integration` | Integration tests               |
| `test:e2e`         | End-to-end tests                |
| `proof:check`      | Proofs                          |
| `build`            | Build, after every check passed |

A single package and a workspace are both served. In a workspace each package declares what checks it, and the status carries the package name, as `Lint (@scope/name)`. The root's own scripts drive the packages and are not checks, with one exception: a check of the whole repository, which the root declares and which runs once, from the root, on every pull request. `proof:check` is one, so proofs can sit beside one package or cover the repository.

## What the platform runs in every repository

Some checks need nothing a project wrote, so the program runs them itself and no repository declares, forgets or weakens them.

| Check          | What runs                                                                   | Fails when                                               |
| -------------- | --------------------------------------------------------------------------- | -------------------------------------------------------- |
| Security audit | `pnpm audit` on the lockfile alone, outside the project's own configuration | A dependency has a known advisory rated high or critical |

A red audit is repaired in the repository: update the dependency, or force the patched version with a pnpm override. The audit reads no ignore list. An advisory published after a pull request opened turns it red without any change to it, which is the point: the default branch has the same advisory.

To be deployed, a project adds one file and nothing else: a `nextnode.toml` at its root, or beside the `package.json` of each package of a workspace that deploys.

```toml
main = "src/worker.ts"
compatibility_date = "2026-11-01"

[[d1_databases]]
binding = "DB"

[environments.production]
domain = "api.example.com"
```

The keys are Wrangler's own, so the file is also the Worker's local configuration. It names no Worker, no account and no database: the platform derives every name from the repository and the package. A file with a `[package]` table publishes the package beside it to npm instead. Every key is in [docs/nextnode-toml.md](docs/nextnode-toml.md).

## Quickstart

A project repository holds no `.github/workflows/` files. Onboarding takes two sides:

### Project repository

1. Declare `packageManager` (`pnpm@X.Y.Z`), `engines.node` (a major Node strips types on, see [src/domain/toolchain.ts](src/domain/toolchain.ts)), and the check/build `scripts` above in the root `package.json`.
2. To deploy, add `nextnode.toml` at the repository root (single package) or beside each deployable package's `package.json` (workspace). Production is the only CI environment; for local Worker development, run `wrangler dev --config nextnode.toml` and `wrangler types --config nextnode.toml`. Every accepted key is in [docs/nextnode-toml.md](docs/nextnode-toml.md).
3. For an npm package, set its `repository` field and run `pnpm setup-npm <path-to-project-checkout>` from a checkout of this repository with dependencies installed before the first publishing merge. See [docs/deployment.md](docs/deployment.md#setting-up-npm).

### Organization

1. Confirm the one-time organization prerequisites (the three rulesets and, for Worker releases, the `NEXTNODE_DEPLOY_*` organization variables and secret) in [docs/deployment.md](docs/deployment.md#setting-up-a-repository).
2. Add the repository to the include list of the rulesets it needs: `Checks` for pull request verification, and both `Deploy plan` and `Deploy` (which also locks `deployments`) for any repository that deploys Workers or publishes npm packages. For Worker repositories, also grant repository access to the `NEXTNODE_DEPLOY_*` organization variables and secret when scoped to selected repositories.
3. Open a pull request into the default branch as a person: `Deploy plan` opens the standing pull request (`main` into `deployments`), whose first run waits for one maintainer approval.

## Where to look

| Question                                                                            | Source of truth                                                                                                                                                            |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which scripts run as checks, and how workspace selection works                      | [docs/architecture.md](docs/architecture.md), [src/domain/checks.ts](src/domain/checks.ts), [src/domain/selection.ts](src/domain/selection.ts)                             |
| What `nextnode.toml` accepts, dev vs prod surface, and derived names                | [docs/nextnode-toml.md](docs/nextnode-toml.md), [src/domain/nextnode-toml.ts](src/domain/nextnode-toml.ts), [src/domain/nextnode-worker.ts](src/domain/nextnode-worker.ts) |
| PR life cycle, onboarding, trust boundary, reading evidence, rollbacks and failures | [docs/deployment.md](docs/deployment.md), [src/domain/release-failure.ts](src/domain/release-failure.ts), [src/domain/platform.ts](src/domain/platform.ts)                 |
| Workflow triggers, job permissions, and CLI entry points                            | [.github/workflows](.github/workflows), [src/cli.ts](src/cli.ts), [src/main.ts](src/main.ts)                                                                               |
| Rules for changing this repository, local canary runs, and security probes          | [AGENTS.md](AGENTS.md)                                                                                                                                                     |
