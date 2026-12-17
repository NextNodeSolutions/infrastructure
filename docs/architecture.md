# Architecture

How this repository splits responsibility between workflow files and the TypeScript program, and how a `Checks` run executes. The deploy workflows share the same split and are documented in [deployment.md](deployment.md). The invariants governing changes live in [AGENTS.md](../AGENTS.md).

## The parts

```mermaid
flowchart TD
    W[Workflow files, one per workflow] --> J[Jobs]
    J -->|one run line| E[Program entry point]
    E --> M[Commands, one per job]
    M --> A[Adapters, one per kind of IO and per outside system]
    M --> O[Domain, data in and data out]
    A -.reads types.-> O
    A --> X[Files, processes, git, pnpm, GitHub, the vault, Cloudflare, the registry]
```

A workflow file holds only what GitHub itself reads. Every decision belongs to the program.

| The workflow file decides                             | The program decides                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------ |
| Triggers and concurrency cancellation                 | Whether the repository has anything to check or deploy             |
| Per-job permissions and which token GitHub supplies   | Whether manifests and `nextnode.toml` are valid, and how to refuse |
| Job graph, `if` guards, and matrix expansion          | Which packages a change reaches and which executor runs them       |
| Pinned actions, runner image, and Node setup          | Which statuses exist and the exact argument arrays each runs       |
| Passing matrix entries, outputs, and tokens via `env` | Output values, annotations, and job summaries                      |

The program has three layers enforced by [oxlint.config.ts](../oxlint.config.ts):

- **Domain** (`src/domain/`): pure types and rules with no IO and no imports outside itself. Decodes manifests and declarations, detects the executor, computes pnpm filters, builds command argument arrays, and renders outputs and summaries.
- **Adapters** (`src/adapters/`): each encapsulates one kind of IO or outside system (files, child processes, git, pnpm, audit, GitHub channels and API, Tailscale, Infisical, Cloudflare, Pulumi, Wrangler, npm, Sigstore) and may import only domain modules and sibling adapters.
- **Commands** (`src/commands/`): one module per job, wiring adapters and domain together.

[src/cli.ts](../src/cli.ts) moves the program out of the project tree and loads [src/main.ts](../src/main.ts), which dispatches on the command name and turns any `Refusal` into a file-scoped GitHub error annotation. One interactive command is run by a person rather than CI: [src/setup-npm.ts](../src/setup-npm.ts) (`pnpm setup-npm`) prints to a terminal and uses the person's local npm session, so no workflow file invokes it.

The deploy commands reuse manifest decoding, executor detection, build command tables, and pnpm filtering, adding `nextnode.toml` decoding, deployment selection, generated tool configurations, and adapters for external services.

## How a job gets the program

```mermaid
sequenceDiagram
    autonumber
    participant J as Job
    participant G as GitHub
    participant P as Program
    J->>G: check out the project
    J->>G: check out this repository at the commit of the workflow file
    J->>G: set up the program's Node from .node-version
    J->>P: run one command
    P->>P: move its checkout out of the project tree
    opt a deploy command that needs dependencies
        P->>P: install its own dependencies from its own lockfile
    end
    P->>P: do the job's work
```

Each job checks out this repository at `job.workflow_repository` and `job.workflow_sha` beside the project checkout. A branch under test therefore runs its own program, and `main` runs `main`, with no separate artifact to publish or tag to bump. Because `actions/checkout` only writes inside the workspace, [src/cli.ts](../src/cli.ts) immediately moves the program directory to `RUNNER_TEMP` before importing the rest of the code, so project linters, formatters, and test runners never scan platform files.

Node loads the TypeScript sources directly with type stripping and no build step. Check commands (`discover`, `check`, `ready`, `build`) have zero third-party dependencies and install nothing. Deploy commands that read `nextnode.toml`, sign provenance, or talk to Cloudflare/Pulumi install the program's own dependencies after leaving the project tree, from this repository's lockfile, using the pnpm pinned in this repository's `package.json`, with `--frozen-lockfile --prod --ignore-scripts`:

- **`plain` profile** (`--no-optional`): installs core runtime dependencies (TOML parsing and Sigstore signing) for `deploy-plan`, `deploy-discover`, `deploy-verify`, Hetzner image builds, and package builds and releases.
- **`deploying` profile**: includes the optional providers and deployment tools used by Worker builds and Worker or Hetzner releases.

Third-party packages are dynamically imported only where called, keeping check commands and dependency-free commands (`check-npm-publisher`) runnable with nothing installed.

The program runs on the Node version pinned in `.node-version` unless it checks or builds a pnpm project. Those jobs run on the project's declared `engines.node` major, which must support Node type stripping.

## Checks

### Discover

```mermaid
sequenceDiagram
    autonumber
    participant P as Program
    participant R as Project checkout
    participant N as npm
    participant G as GitHub channels
    P->>R: read the root checks declaration
    alt no declaration
        P->>G: outputs that select nothing, summary says why
    else opted in via nextnode-checks.json
        P->>R: validate opt-in checks and their paths
        P->>G: write matrices, build, and the discovery summary
    else manifest incomplete
        Note over P,G: refused with an annotation on package.json naming the field
    else
        P->>R: detect pnpm-workspace.yaml and turbo.json
        opt workspace on a pull request
            P->>R: compute merge base with target branch and check root files changed
        end
        opt workspace
            P->>N: run pnpm at the declared version to list selected packages
            P->>R: read the manifest of each selected package
        end
        P->>P: split checks into security, quality, and merge matrices
        P->>G: write node, security, quality, merge, mergeNames, and build outputs
        P->>G: write summary with selection reason, packages, repository-wide checks, merge gate, and program revision
    end
```

Discover validates the root `package.json` before fetching pnpm (via `npm exec --package=pnpm@<version>`), so a bad `packageManager` or `engines.node` always fails with a clear file annotation. Its outputs (`node`, `security`, `quality`, `merge`, `mergeNames`, `build`) are the contract with downstream jobs. Each matrix entry carries a `kind`. Entries for pnpm scripts and builds carry the detected `executor`. `mergeNames` carries only the JSON list of merge check names so the `Ready for review` job stays well below Linux's single environment variable limit even at GitHub's matrix cap. Every output is strictly single-line; values containing line breaks are refused by [src/adapters/github.ts](../src/adapters/github.ts).

#### Which packages run

```mermaid
flowchart TD
    A[Root package.json] -->|no pnpm-workspace.yaml| S[The single package]
    A -->|pnpm-workspace.yaml| E{Pull request?}
    E -->|no, workflow_call| ALL[Every package]
    E -->|yes| R{Root file changed since merge base?}
    R -->|yes| ALL
    R -->|no| F[Packages changed since merge base<br/>and their transitive dependents]
```

Selection follows the pnpm dependency graph rather than static path filters. A change in a shared package selects every package that depends on it transitively. Comparing against the merge base with `GITHUB_BASE_REF` ensures an older branch is not penalized for unrelated commits on the target branch.

A change to any root file listed in `ROOT_FILES` in [src/domain/selection.ts](../src/domain/selection.ts) (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `turbo.json`, `.npmrc`) selects every workspace package because all packages depend on those files.

Two filters apply in `Checks` (and not in `Deploy`):

- Markdown files (`**/*.md`) are ignored when computing changed packages.
- Test-only changes (`**/*.{test,spec}.*`) select the changed package without propagating to its dependents.

Package selection applies to package-scoped checks and `build` only. Repository-wide root checks (declared at a workspace root and marked `isRepositoryWide` in [src/domain/checks.ts](../src/domain/checks.ts), such as `proof:check`) and the platform `Security audit` are always included whenever a root `package.json` exists.

### Ready for review and merge checks

Checks in [src/domain/checks.ts](../src/domain/checks.ts) belong to two stages: `quality` (runs on every push, drafts included) and `merge` (runs once the pull request is ready for review). `Security audit` runs in its own `security` matrix for pnpm projects.

When `merge` is non-empty, `Ready for review` runs once before the `merge` matrix expands (a point-in-time check). It checks out nothing of the project, uses `contents: read` and `pull-requests: read`, and reads the pull request's live `draft` boolean from the GitHub API rather than from the event payload — because a re-run keeps the event payload of the first attempt.

- On a draft pull request, `Ready for review` fails with an annotation naming the deferred checks and how to run them, and the `merge` matrix is skipped. Failing is required by GitHub's ruleset semantics: ruleset-required workflows run only on `opened`, `synchronize`, and `reopened`, never on `ready_for_review`, and a ruleset reads the run's conclusion. Skipping the gate on a draft would produce a green run that lets the pull request merge unchecked the moment it is marked ready.
- Once the pull request is marked ready for review, re-running the failed jobs of that run (`rerun-failed-jobs`) re-runs `Ready for review` and expands the `merge` matrix without re-running already-green `Security`, `Code quality`, or `Build` jobs; pushing a new commit runs a fresh workflow where `Ready for review` passes and `merge` runs immediately.
- If a pull request is converted back to draft after `Ready for review` already passed, queued merge jobs or a failed merge job retry may still run, while GitHub itself blocks merging any draft pull request.
- When `merge` is empty, `Ready for review` and `merge` are both skipped so draft pull requests without merge-stage checks stay green. On a non-`pull_request` `workflow_call` run, `Ready for review` passes directly and runs `merge`; any `workflow_call` caller must still grant `contents: read` and `pull-requests: read` because GitHub validates reusable workflow job permissions before any job starts.

### Check and Build

```mermaid
sequenceDiagram
    autonumber
    participant J as Job
    participant P as Program
    participant R as Project checkout
    opt pnpm project
        J->>J: set up the project's pnpm and Node versions
    end
    J->>P: run with CHECK or BUILD as one JSON variable
    alt pnpm script check or build
        P->>R: pnpm install --frozen-lockfile
        P->>R: run the executor's commands for the package and script
    else security audit
        P->>P: copy pnpm-lock.yaml beside an empty package.json in RUNNER_TEMP
        P->>P: run pnpm audit --audit-level high there without installing
    else opted-in repository check or build
        P->>R: run the selected tool with arguments from the central catalogue
    end
```

| Repository                  | Executor | What runs before a package script                                     |
| --------------------------- | -------- | --------------------------------------------------------------------- |
| Single package              | `single` | Nothing (`pnpm run <script>`)                                         |
| Workspace                   | `pnpm`   | `build` of the package's workspace dependencies when they declare one |
| Workspace with `turbo.json` | `turbo`  | Whatever `turbo.json` `dependsOn` specifies, using Turborepo's graph  |

A workspace root repository-wide check runs with the `single` executor from the repository root with no prior workspace builds, so its script builds what it needs. The `Build` job runs after `Security` succeeds and `Code quality` succeeds (or is skipped) when at least one selected package declares `build`, executing builds in dependency order through the same executor table in [src/domain/commands.ts](../src/domain/commands.ts).

### What a failure leaves

| Outcome                                                                                                                                                                                    | On the pull request                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Root `package.json` cannot be read, or a required field fails                                                                                                                              | Discover fails with an annotation on `package.json`. No downstream job starts.                                                |
| Draft pull request with merge checks declared                                                                                                                                              | Security, Code quality, and Build run; Ready for review fails, merge checks are skipped, and merge stays blocked until ready. |
| A security or code quality check fails                                                                                                                                                     | Its status is red, sibling checks finish (`fail-fast: false`), and Build is skipped.                                          |
| A merge check fails                                                                                                                                                                        | Its status is red, sibling merge checks finish (`fail-fast: false`), and merge is blocked.                                    |
| Build fails                                                                                                                                                                                | The Build status is red.                                                                                                      |
| A newer push arrives on the pull request                                                                                                                                                   | The in-progress run is cancelled.                                                                                             |
| Neither root checks declaration exists                                                                                                                                                     | Discover is green, no other job runs, and the summary explains why.                                                           |
| `nextnode-checks.json` is invalid, sits beside a root `package.json`, opts into Cargo without a committed `Cargo.lock`, or names a path that is missing or resolves outside the repository | Discover fails with an annotation on the file it names. No downstream job starts.                                             |
| A Bend or Lean archive does not match its pinned SHA-256 digest                                                                                                                            | The Proofs job refuses the archive before extraction and skips the proof script.                                              |
| A dependency has a high or critical advisory                                                                                                                                               | Security audit fails and prints the advisories and patched versions.                                                          |
| No `pnpm-lock.yaml` beside root `package.json`                                                                                                                                             | Security audit fails with an annotation on `pnpm-lock.yaml`.                                                                  |
| The program hits an unexpected error                                                                                                                                                       | The job fails with an error annotation and the step log shows the failing command.                                            |

## Deployments

`Deploy plan`, `Deploy`, and `Publish npm packages` use the same workflow/program split. Unlike `Checks`, deployment workflows handle write tokens and release credentials, so they separate jobs that run project code from jobs that hold write permissions or identity tokens. See [deployment.md](deployment.md).

## Trust boundary

This boundary covers `Checks`. Deployment workflows preserve it for every job that runs the project and add a second boundary around credentialed jobs in [deployment.md](deployment.md#trust-boundary).

| Trusted                                                                                                                 | Untrusted                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The runner job with its read-only repository token (`contents: read`, plus `pull-requests: read` on `Ready for review`) | The project's code, dependencies and lifecycle scripts, `.npmrc`, workspace config, package names, script names, and lockfile; `nextnode-checks.json`, the paths it declares, the Bend proof script, the Python tests and the Cargo build scripts it opts into |

Checkout steps set `persist-credentials: false`, and `Checks` requests no write permissions or OIDC identity token. `Ready for review` checks out nothing of the project, reads `GITHUB_TOKEN` once via `takeGitHub` (removing it from `process.env`), reads the pull request number from GitHub's event payload, and queries only `GET /repos/<owner>/<repo>/pulls/<number>`. Every project-controlled value crosses the boundary only as decoded JSON, as an element of a child-process argument array (never passed to a shell), or as an explicit `env` variable. No `run:` line interpolates a project value. Outputs and workflow commands pass exclusively through [src/adapters/github.ts](../src/adapters/github.ts), which rejects line breaks in outputs and escapes command properties and data.

`nextnode-checks.json` chooses checks from the program's catalogue and names paths; it never supplies a command, an argument or a tool version outside that catalogue ([src/domain/repo-checks.ts](../src/domain/repo-checks.ts), [src/domain/commands.ts](../src/domain/commands.ts)). A declared path is confined twice: its text must be repository-relative, made only of letters, digits, `_`, `.`, `-` and `/`, with no leading `/` or `-` and no `.` or `..` segment, and on disk it must exist and, links resolved, stay inside the checkout. Discover checks both, and each check job checks the disk again before it runs the tool.

The program pairs each Bend release with the Lean toolchain that builds its BendTT kernel. It streams each archive to `RUNNER_TEMP` while hashing it, verifies the pinned SHA-256 digest before extraction, and removes the archive after extraction or failure. The proof script gets a fresh `HOME` and a `PATH` that starts with the verified Bend and Lean binaries followed by system directories. [Toolchain pins](../src/domain/bend-cli.ts)

The security audit must not be influenced by project configuration, so [src/adapters/audit.ts](../src/adapters/audit.ts) never executes `pnpm install` and never runs `pnpm audit` inside the project tree. It copies only `pnpm-lock.yaml` beside an empty `{}` `package.json` in a fresh directory under `RUNNER_TEMP` and runs `pnpm audit --audit-level high` there.

| Guarantee                                    | Probe (run via `check` with the `audit` matrix entry)                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| A project cannot silence an advisory         | Add the lockfile's advisory IDs under `pnpm.auditConfig.ignoreGhsas` in `package.json`: the audit still fails on them.      |
| A project cannot redirect the audit registry | Add an `.npmrc` pointing `registry` at an unreachable or empty endpoint: the audit still reports the lockfile's advisories. |
