# Deployment

How a merge into a repository's default branch becomes a live Cloudflare Worker or Hetzner service, or a published npm package: which workflows start, what each job holds, what gets selected, how failures and rollbacks behave, and how the trust boundary is enforced. What a project declares is in [nextnode-toml.md](nextnode-toml.md). The rules governing changes to this repository are in [AGENTS.md](../AGENTS.md).

## How a merge deploys

```mermaid
sequenceDiagram
    autonumber
    participant P as Person
    participant G as GitHub
    participant D as Deploy run
    P->>G: merge a pull request into the default branch
    G->>D: the push runs the repository's deploy.yml, which calls Deploy and Publish npm packages
    D->>D: deploy the commit the default branch now points at
```

Each repository that declares a deployable carries one workflow file, `.github/workflows/deploy.yml`, whose text the program writes ([src/domain/deploy-caller.ts](../src/domain/deploy-caller.ts)). A push to `main` runs it automatically for auto environments (`dev` and `production` when `approval = false`) and npm packages; gated production deploys on manual `workflow_dispatch` on `main` (`environment = production`). It calls the two deployment workflows of this repository at `main`:

- **Cloudflare Workers and Hetzner applications** deploy through `Deploy` ([.github/workflows/deploy.yml](../.github/workflows/deploy.yml)), the one workflow that the vault and Tailscale admit.
- **npm packages** publish through `Publish npm packages` ([.github/workflows/publish-npm.yml](../.github/workflows/publish-npm.yml)), which holds no vault or Tailscale access. npm Trusted Publishing matches the calling workflow file (`deploy.yml`) in the package repository.

Each of the two skips the kinds the other deploys and says so in its summary.

The caller belongs to the platform, not to the project. `Deploy plan`, which every pull request into the default branch must pass, refuses the pull request of a repository that declares a deployable when its `deploy.yml` is missing or differs from the program's text by a single byte, and its summary shows the exact file to write. The text is written as the standards' formatter writes YAML, so a project's own format check keeps it as it is. A push ruleset on `.github/workflows/**` keeps the workflow files of private repositories out of reach of everyone but organization owners.

### Life cycle

| Event                                                                    | Workflows that run                                               | What happens                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request into the default branch                                     | `Checks`, `Deploy plan`                                          | `Checks` verifies changed packages and cancels on new pushes. `Deploy plan` reports what a merge would deploy, flags unlisted npm packages with setup guidance, and refuses a missing or changed `deploy.yml`. Neither workflow deploys or requests OIDC credentials.                                               |
| Push to the default branch (a merge)                                     | `Deploy` and `Publish npm packages`, called by `deploy.yml`      | Runs queue per repository and never cancel mid-flight (`cancel-in-progress: false`); `Deploy` releases auto targets (`dev`, and `production` with `approval = false`) changed since their last verified deployment and skips gated targets until dispatched; `Publish npm packages` publishes new package versions. |
| Manual `workflow_dispatch` on the default branch                         | `Deploy`, called by `deploy.yml` (`environment = production`)    | Releases only the selected environment's targets changed since their last verified deployment; `Publish npm packages` does not run.                                                                                                                                                                                 |
| Push or dispatch on another branch whose `deploy.yml` calls the platform | `Deploy` and `Publish npm packages`, if that file triggers on it | `Discover` outputs an empty build matrix and ends green. Any `Release` or `npm publisher authorization` job started anyway refuses before reading project data or requesting credentials, and the vault and Tailscale refuse the run's identity.                                                                    |

Deployment runs for one repository queue behind each other and never cancel mid-flight, because a half-finished deployment is worse than a delayed one. A queued run waiting to start can be superseded by a newer push without losing anything, because each run deploys everything since the last verified success.

| Situation                                                                | What happens                                                                                                                                                                                                            |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A merge performed with a workflow's `GITHUB_TOKEN` (scripted auto-merge) | GitHub starts no workflow for a push made with that token, so nothing deploys until the next push to the default branch, which deploys everything pending. Merges by a person or with a GitHub App token start the run. |
| A run is cancelled, fails, or never starts                               | The last verified deployment stays the baseline: the next push to the default branch, or a re-run of the failed jobs, deploys everything since.                                                                         |
| The default branch is not `main`                                         | `deploy.yml` never runs, because it triggers on `main` alone, which is the only branch that the vault and Tailscale admit.                                                                                              |

## The jobs and what each holds

| Workflow               | Runs on                              | Job                           | What it does with the project                  | What it holds                                                                                                |
| ---------------------- | ------------------------------------ | ----------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `Deploy plan`          | Pull request into the default branch | `Plan`                        | Reads files, runs pnpm                         | Read-only repository token (`actions`, `contents`, `deployments`)                                            |
| `Deploy`               | Push to the default branch           | `Discover`                    | Reads files, runs pnpm                         | Read-only repository token (`actions`, `contents`, `deployments`)                                            |
|                        |                                      | `Build <deployable>`          | Installs, builds, and bundles                  | Read-only repository token (`contents: read`)                                                                |
|                        |                                      | `Release <deployable>`        | Nothing: no checkout, no install, no execution | Repository token (`contents: read`, `deployments: write`) and OIDC `id-token: write`                         |
| `Publish npm packages` | Push to the default branch           | `Discover`                    | Reads files, runs pnpm (`DEPLOY_KIND=package`) | Read-only repository token (`actions`, `contents`, `deployments`)                                            |
|                        |                                      | `npm publisher authorization` | Nothing: no checkout, no install, no execution | Read-only repository token (`contents: read`) and OIDC `id-token: write` (npm exchange check only)           |
|                        |                                      | `Build <deployable>`          | Installs, builds, and packs tarball            | Read-only repository token (`contents: read`)                                                                |
|                        |                                      | `Release <deployable>`        | Nothing: no checkout, no install, no execution | Repository token (`contents: read`, `deployments: write`) and OIDC `id-token: write` (no Tailscale or vault) |

The split is the core security boundary: a job either runs project code or holds write/OIDC capabilities, never both.

## What a run deploys

Each `nextnode.toml` and adjacent `package.json` defines one deployable, named once (see [nextnode-toml.md](nextnode-toml.md#the-names-the-platform-derives)). That name serves as the Cloudflare Worker name, the GitHub environment recording deployments, the Pulumi stack name, and the build artifact name.

```mermaid
flowchart TD
    A[A deployable at the commit] -->|Worker or Hetzner| B{Last verified successful deployment}
    A -->|npm package| P{Registry has this version}
    B -->|none| Y[Wanted]
    B -->|this commit| N[Skipped, with reason in summary]
    B -->|a newer commit| N
    B -->|commit outside this history| Y
    B -->|an older commit| C{Does a change since then reach its package}
    C -->|yes| Y
    C -->|no| N
    Y --> R[Built and released]
    P -->|yes| N
    P -->|no| R
```

For a Worker or Hetzner application, the baseline is the most recent GitHub deployment record in the deployable's environment whose `success` status passes [src/adapters/github-release-proof.ts](../src/adapters/github-release-proof.ts): its `log_url` must identify a `push` or `workflow_dispatch` run on `main` of the repository's `.github/workflows/deploy.yml` at the same `head_sha`, which called this repository's `deploy.yml` at `main`, with a successful `deploy / Release <deployable>` job across its attempts. `Deploy plan` keeps every `deploy.yml` on the default branch to the platform's caller, so a project-authored workflow cannot forge that baseline, and a deleted proof simply triggers a fresh deploy rather than skipping one.

Because the pipeline keeps no separate release database, a failed, cancelled, or missed run self-heals on the next run. Independently of deployment records, both `deploy-verify` and `deploy-release` check that `event.headSha` is still the live default-branch tip (`refuseStale`) before requesting credentials, so an older run never overwrites a newer commit even if deployment records were deleted.

A change reaches a workspace package when `pnpm --filter ...[<deployed>]` selects it (the package or any transitive dependency changed), or when any root file in `ROOT_FILES` ([src/domain/selection.ts](../src/domain/selection.ts)) changed. For a Rust Worker (`Cargo.toml` beside `nextnode.toml` defining a `cdylib` crate depending on `worker`), changes in the crate, its transitive Cargo path dependencies, or workspace Cargo and toolchain files also select it. Changes to `nextnode.toml` also select workspace applications so linked addresses are refreshed. Single-package repositories are always reached. Unlike `Checks`, deployment selection ignores no files: Markdown and content files trigger deployment just like source code.

An npm package publishes once per version: a merge that does not change `package.json` `version` skips publication and states so in the summary.

## A Deploy run

```mermaid
sequenceDiagram
    autonumber
    participant D as Discover job
    participant B as Build jobs
    participant R as Release jobs
    participant G as GitHub
    D->>G: read event, last verified Worker deployments, and npm versions
    D->>B: emit wanted deployables as a matrix
    B->>B: install, build, and bundle or pack each deployable on its own runner
    B->>G: upload plain files as build artifacts
    R->>G: download artifact for this deployable
    R->>G: deploy-verify checks the push to the default branch, its live tip, committed declaration, and plain files
    Note over R,G: refused before joining the tailnet or requesting credentials unless every check passes
    opt verified Worker release (deploy.yml only)
        R->>R: join private tailnet via Tailscale Workload Identity Federation
    end
    R->>G: record deployment as in_progress
    R->>R: release Worker or publish npm package
    R->>G: record success with URL, or failure with cause
```

Builds and releases run in parallel per deployable (`fail-fast: false`), so one deployable failing stops no other.

Each `Build` job builds its deployable and stages plain outputs in a scratch directory under `RUNNER_TEMP`.

- **Worker**. Build runs the declared `build` script through the detected executor. For a Rust Worker, Build verifies that Cargo can resolve the committed lockfile and puts the matching, SHA-256-verified `worker-build` on `PATH`. If the Rust Worker declares no `build` script, Build runs `worker-build --release -- --locked` directly. Wrangler produces a dry-run bundle (`--dry-run --outdir`, with no Cloudflare credentials) alongside any declared `[assets]` directory and D1 `migrations_dir`. Every declared path must resolve inside the deployable directory after build, and asset and migration trees must contain only regular files and directories. Copies use `dereference: false` so Release can refuse any link created during the copy.
- **npm package**. Build runs the declared `build` script through the detected executor and stages the single `.tgz` tarball written by `pnpm pack`.

- **Hetzner**: one Linux AMD64 Docker image archive per declared service. Docker builds the archives in the credential-free build job. The release runs the pinned registry client in scratch space, publishes the archive to GHCR, retrieves it by digest and transfers it over Tailscale SSH for import on the VPS.

### Releasing a Hetzner application

The release verifies the repository ID and hostname against the platform-owned VPS assignment. It records app placement, hostnames and buckets before creating resources. The VPS stack owns the VM and firewall. The app stack owns DNS, Origin CA certificates, generated secrets, R2 buckets and their access tokens. The release attaches declared public bucket hostnames through Cloudflare after the buckets exist. Removing a public hostname from the declaration leaves the bucket accessible at that hostname. Disable the attachment in Cloudflare to make the bucket private. Adding the declaration back enables the attachment again. The platform refuses an untracked server with the assignment's name and checks that a tracked server still matches the assignment and has deletion and rebuild protection. If Hetzner retires the pinned Ubuntu image, update `VPS_IMAGE` in `src/domain/hetzner-platform.ts` to a supported AMD64 image and verify bootstrap on a disposable VPS.

The VPS installs Docker from the Ubuntu archive snapshot in `src/domain/hetzner-bootstrap.ts`. If a fresh VPS fails to join the tailnet, open the Hetzner console and check `cloud-init status --long` and `/var/log/cloud-init-output.log`. If the archive fetch or package install failed, resolve that error and run `/usr/local/sbin/nextnode-init` as root. The VPS joins the tailnet with a single-use key carrying the server tags for its assigned `environments` (`tag:server-dev`, `tag:server-prod`). A shared multi-environment VPS carries multiple tags so each environment's runner reaches only VPSs assigned to it, while Compose projects, Caddy fragments, and PostgreSQL volumes stay isolated per environment. Before sending images or runtime secrets, the runner verifies the SSH host key, bootstrap identity and the digest of the installed host program. If the program digest differs, an operator uses the Hetzner console to compare the host bootstrap with the trusted workflow revision and install that revision's `src/adapters/hetzner-host.py` as `/usr/local/sbin/nextnode-release`, owned by `root` with mode `0700`. Apply any accompanying host configuration changes before retrying the release. The app environment receives only its declared values and applicable bucket credentials. Each slot of an app has its own Compose network. Caddy joins the network of the slot that serves and reaches the exposed services at that slot's Docker DNS aliases. The host blocks direct access from app networks to the host, VM metadata and the tailnet. Shared assignments share a kernel, proxy and capacity.

Caddy serves one fragment per app. Proxied hostnames require normal Cloudflare edge certificate coverage, Full (strict) and Origin CA issuance permission. Hostnames deeper than the standard edge certificate covers use DNS-only and Caddy ACME. Check the release summary for the selected mode. Changing zone-wide TLS settings is an operator action.

PostgreSQL uses a per-application Compose volume. The host checks database readiness before starting application services. When backups are enabled, WAL-G archives WAL to the derived R2 bucket and `nextnode-backup.timer` schedules a physical backup and logical dump. Each PostgreSQL system identifier has its own archive prefix. After first deployment, start `nextnode-backup.service` as root for the initial base backup and record the system identifier printed in `journalctl -u nextnode-backup.service`. When upgrading an existing VPS, install the backup service and timer from the files generated by `cloudInit` in `src/domain/hetzner-bootstrap.ts`, then enable the timer.

To rehearse recovery, run `/usr/local/sbin/nextnode-release restore-backup <application-project> [<system-identifier>]` as root on a VPS with that application's backup configuration. If the original volume is unavailable, list the `postgres/` prefixes in the backup bucket to find the archived system identifier, then supply it explicitly. The rehearsal restores into a separate volume. A normal release on a replacement VPS starts with a new database. The command fetches the latest physical backup for that cluster into a new volume, starts PostgreSQL on an isolated Compose network with archive uploads disabled, and waits for WAL replay. Use a disposable instance of the application on that network to verify expected data, including writes made after the base backup. The command prints the isolated Compose project and leaves its files under `/var/lib/nextnode`. To discard the rehearsal database after verification, remove the disposable application instance and run `docker compose --file <restore-directory>/compose.json down --volumes`.

The host serializes Compose and Caddy changes. Each application alternates between `blue` and `green` Compose slots on isolated slot networks so services keep their Compose names without cross-slot collisions; when PostgreSQL is declared, it runs in the application's shared Compose project with its persistent volume and attaches to the slot network as `postgres`. A release starts the candidate slot alongside the serving slot, waits for each candidate service's local health endpoint in dependency order, connects Caddy, updates and reloads the Caddy fragment to point at the candidate slot's aliases, and verifies each public endpoint against `X-NextNode-Revision`. Only after public verification succeeds does the host record the active slot and retire the superseded slot, disconnecting Caddy and PostgreSQL from the old network and stopping its containers. A failed release restores the previous slot (still running when replacing an existing deployment), verifies its public routes, and tears down the failed candidate slot. A deployment recorded without a slot keeps serving from the application's own Compose project until the next release moves it into a slot. When R2 access changes, the app stack provisions the new scope and keeps existing tokens through the host health check. After a successful release it revokes superseded tokens. A failed release keeps the previous credentials available for rollback. The next successful release reconciles any outstanding revocations. Images, volumes, buckets and ownership claims persist. Both slots use the same PostgreSQL database while the candidate starts and after a restore, so keep database and service schema changes compatible with the previous image.

For application secrets that a Hetzner service or a Worker declares by name, each NextNode organization repository has its own Infisical project and its own OIDC identity. `Release` logs in to that project directly and reads the Infisical environment matching the target (`dev` or `prod`). A deployable that declares no secret needs neither, and its release performs no application login. To give a repository its application secrets:

1. Create an Infisical project for the repository alone, separate from the platform's, and store the values at the root path of each environment it deploys to. `Release` reads the literal shared secret: it expands no secret reference and follows no import, so store final values there.
2. Create an OIDC identity for that project, with the `Viewer` role on it and access to no other project. Set its audience to `nextnode-app-deploy`, and its access token TTL and maximum TTL to `900` seconds.
3. Bind the identity to exact claims: the immutable `repository_id` and `repository_owner_id`, the immutable `sub` (`repo:<owner>@<owner-id>/<repository>@<repository-id>:environment:<environment>`), `job_workflow_ref` naming this repository's `deploy.yml` at `refs/heads/main`, `workflow_ref` naming the repository's own `.github/workflows/deploy.yml` at `refs/heads/main`, `ref` `refs/heads/main`, and only the `environment` and `event_name` values its releases use.
4. Set `NEXTNODE_APP_INFISICAL_PROJECT_ID` and `NEXTNODE_APP_INFISICAL_IDENTITY_ID` as Actions variables of the repository. They are pointers, not secrets: Infisical decides from the token's signed claims which project a run may read.

External repositories use [Option A](#external-repositories), with the same variables and audience, or [Option B](#external-repositories) (`NEXTNODE_APP_SECRETS`). Use separate credentials and permissions for the application's own resources.

### Releasing a Worker

```mermaid
sequenceDiagram
    autonumber
    participant R as Release job
    participant V as Vault
    participant C as Cloudflare
    participant W as Worker address
    R->>V: verify tailnet MagicDNS peer, log in with OIDC JWT, read platform credentials
    opt file lists [secrets] required
        R->>V: log in to the repository's own project with its own identity, read the declared values
    end
    R->>C: inspect Worker tags and hostname holder / DNS records
    Note over R,C: refused before reserving claims if hostname is taken or untagged Worker exists
    R->>C: reserve Worker, hostname, D1, and R2 names with create-only writes in R2 state bucket
    opt file binds D1 databases or R2 buckets
        R->>C: create missing stores (or re-import retained ones) through Pulumi
    end
    R->>C: capture active Worker deployment and traffic distribution
    opt file declares crons, including an explicit empty list
        R->>C: capture current cron schedules
    end
    opt a D1 database declares migrations_dir
        R->>C: apply pending remote D1 migrations
    end
    R->>C: upload bundle and assets using platform-generated Wrangler config
    loop within configured health budget
        R->>W: probe health path
    end
    alt healthy and active deployment matches uploaded version
        opt file declares crons
            R->>C: verify and reconcile cron schedules
        end
        alt schedules verified or unmanaged
            R->>C: tag Worker
        else schedule reconciliation failed
            Note over R,C: use the same version rollback only after verifying the previous schedules
        end
    else unhealthy and a previous deployment existed
        R->>C: confirm failed uploaded version is still actively serving
        R->>C: restore exact previous version(s) and traffic split (forced when the release uploaded secrets)
        R->>C: read back active deployment to verify restored revision and distribution
        loop within standard health budget
            R->>W: verify restored revision answers health path
        end
    end
```

The Release job generates Wrangler's configuration from scratch ([src/domain/wrangler-config.ts](../src/domain/wrangler-config.ts)) and uploads the pre-built bundle with `no_bundle: true`, so what serves is byte-for-byte what the Build job produced.

D1 databases and R2 buckets are provisioned through Pulumi (one project per repository, one stack per deployable) backed by the encrypted private R2 state bucket (`nextnode-ci-state`) with `retainOnDelete: true`. Removing a binding from `nextnode.toml` leaves the store intact in Cloudflare for a person to delete manually; re-adding the binding later imports the retained store back into the Pulumi stack with its data intact instead of recreating it.

Before provisioning or uploading, [src/commands/release-claims.ts](../src/commands/release-claims.ts) reserves ownership records under `ownership/` in the private R2 state bucket for the Worker, optional hostname, and each D1/R2 store using R2's [create-only conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/#atomicity) (`If-None-Match: *`). Each record binds the name to `<repositoryId>/<deployable>`, keyed by GitHub's immutable repository ID. Retries by the same owner succeed; competing owners fail without replacing the claim; uncertain HTTP responses fail rather than assuming a name is free. Ownership claims never expire automatically and remain after failed releases or removed bindings; reassigning a claimed name requires an explicit owner-approved state operation, not a `nextnode.toml` edit.

Renaming a repository or workspace package derives new deployable and store names. The next release creates new Workers, stacks, databases, and buckets alongside the old ones, which continue serving until removed manually. A custom domain remains claimed by the old Worker name until reassigned explicitly.

Names listed under `[secrets]` `required` are resolved for the target environment from the source described under [Releasing a Hetzner application](#releasing-a-hetzner-application). The values reach Wrangler as a JSON file in its scratch directory, readable by the runner user alone and removed after the upload, and the upload stores them as secret bindings of the Worker. A name the vault does not hold fails the release before anything changes in Cloudflare. Removing a name from the declaration leaves its binding on the Worker.

A Worker release is healthy when the health path answers with any HTTP status below `400` (redirects included, `redirect: 'manual'`, `cache-control: no-cache`) within its configured budget ([src/domain/release-policy.ts](../src/domain/release-policy.ts)): a short standard budget for normal releases, extended only on first custom-hostname attachment to allow certificate issuance. Replacing an existing deployment requires consecutive healthy responses so stale edge responses cannot produce a false positive. For managed cron schedules, the release captures the uploaded deployment ID before probing health. After health succeeds, it reads back Cloudflare's active deployment to confirm the uploaded version is still serving. It then reconciles declared schedules, applies the repository tag, and records GitHub deployment `success`.

A release with `[triggers].crons` captures the live schedule list before upload. The generated Wrangler config omits `triggers` so upload leaves schedules untouched. After HTTP health and active-version verification, the release reads the schedules again. It skips the write if the desired list is already current. Otherwise, it requires the list to match the snapshot before replacing it and verifying the result by reading it back. Omitting `crons` makes zero schedule API calls. Cron changes propagate separately from API read-back, so the candidate must tolerate the previous schedules during cutover. [Schedule reconciliation](../src/commands/release-schedules.ts) · [Cloudflare schedules API](https://developers.cloudflare.com/api/workers/scripts/schedules/methods/update/) · [Cloudflare Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

After an explicit schedule write refusal, the release can roll back the version once it verifies the captured schedule list is still current. If Cloudflare confirmed the write but verification failed, the release can restore and verify the captured list before reverting the version. An unconfirmed write or restore request may still take effect after the client stops waiting. The release fails without issuing a version rollback when a write remains unconfirmed, it detects unexpected drift, or it cannot verify the schedule recovery. The separate deployment and schedule API requests leave gaps in which dashboard edits can occur.

If health fails or schedule recovery confirms the previous list, [src/commands/release-rollback.ts](../src/commands/release-rollback.ts) runs automatic rollback under the same workflow concurrency lock: it confirms the failed upload is still the active deployment, restores the exact captured previous version(s) and traffic split via Cloudflare's Workers Deployments API, reads back Cloudflare's active deployment to verify the restored ID and traffic split, and probes the restored versions' declared health path for consecutive healthy responses. Release reads the commit recorded in each restored Cloudflare version's message and decodes that commit's declaration through the GitHub API. If it cannot identify a common path for the restored versions, it reports the restored traffic split with health unverified. Cloudflare refuses to restore a version whose secrets have changed since, and a Worker upload keeps every secret it is not given, so the restore is forced exactly when the release uploaded secrets: the previous version then serves again with the secret values it served with before the release, including a value the release meant to rotate. The GitHub run and deployment record always remain `failure` (keeping the last successful commit as baseline), and applied D1 migrations are never reverted.

### Publishing a package

```mermaid
sequenceDiagram
    autonumber
    participant R as Release job
    participant S as Sigstore
    participant N as npm registry
    R->>R: verify tarball layout, absence of publishConfig, and committed name/version
    R->>N: exchange GitHub OIDC token for a single-package publish token
    opt repository visibility is public
        R->>S: exchange GitHub OIDC token for Fulcio certificate and sign SLSA provenance
        S-->>R: signed bundle recorded in Rekor transparency log
    end
    R->>N: npm publish with --ignore-scripts, explicit registry, and optional --provenance-file
    Note over R,N: npm indexes the version asynchronously; Release does not wait
```

Neither the platform nor the vault holds any npm token. Each package authorizes its repository's `.github/workflows/deploy.yml` as an npm Trusted Publisher, and `Publish npm packages` exchanges GitHub's OIDC token for a short-lived token scoped to that single package. In the same run, the `npm publisher authorization` job (`check-npm-publisher`) tests OIDC token exchange for every declared package and reports direct npm access-settings links if any publisher trust is missing.

For public repositories, [src/adapters/provenance.ts](../src/adapters/provenance.ts) signs a SLSA v1 provenance statement directly via `sigstore` (recording both the OIDC signing certificate's ref/SHA and the pushed commit actually built by `Build`) and hands the finished bundle to `npm publish --provenance-file`, so `npm` never sees the run's OIDC identity. Private and internal repositories publish without provenance so private repository names never enter the public transparency log (and because npm accepts provenance only for public repositories).

### The states of a deployment

```mermaid
stateDiagram-v2
    state "Refused, nothing recorded" as Refused
    state "In progress" as InProgress
    state "Failed, the previous version serves" as Unchanged
    state "Failed, rolled back to the previous version" as RolledBack
    state "Failed, first deployment or rollback incomplete" as Unhealthy
    state "Failed after upload, inspect the Worker" as InspectWorker
    state "Succeeded, the next baseline" as Serving
    [*] --> Requested
    Requested --> Refused: push outside the default branch, stale commit, mismatched declaration, non-plain artifact
    Requested --> InProgress: recorded on GitHub
    InProgress --> Unchanged: refused or failed before upload or publish
    InProgress --> RolledBack: health or cron reconciliation failed, previous version restored and verified
    InProgress --> Unhealthy: health or cron reconciliation failed, first deployment or rollback incomplete
    InProgress --> InspectWorker: active deployment, cron schedules, or tag could not be verified
    InProgress --> Serving: Worker verified and tagged, or package published
    Refused --> [*]
    Unchanged --> [*]
    RolledBack --> [*]
    Unhealthy --> [*]
    InspectWorker --> [*]
    Serving --> [*]
```

Every failed state leaves the last verified successful deployment as the baseline. Merging a fix or re-running failed jobs deploys everything since that baseline. Re-running failed `Release` jobs reuses the run's uploaded build artifacts while they remain within retention; after retention expires, re-run all jobs.

### What a failure leaves

| Outcome                                                          | What is left                                                                                                                                                                                                   | Next action                                                                                                                   |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `nextnode.toml` or adjacent `package.json` is invalid            | `Discover` fails with a file annotation naming the field. Nothing builds.                                                                                                                                      | Fix the file.                                                                                                                 |
| A `Build` job fails                                              | That deployable is not released; sibling deployables proceed.                                                                                                                                                  | Fix the build and merge (or re-run if transient).                                                                             |
| `deploy-verify` or `deploy-release` refuses before recording     | Nothing recorded and nothing changed in Cloudflare or npm.                                                                                                                                                     | Follow the refusal message.                                                                                                   |
| Commit is no longer the default-branch tip                       | Refused before dependency install or credentials; nothing recorded; serving version unchanged.                                                                                                                 | None; let the newer run deploy.                                                                                               |
| Vault refuses OIDC login                                         | Failed GitHub deployment record; nothing changed in Cloudflare.                                                                                                                                                | Verify the run follows a push to `main` through the platform's `deploy.yml` and the organization's OIDC admission matches.    |
| Hostname taken, zone missing, or existing Worker not handed over | Failed record; existing Workers, DNS, and stores unchanged; no ownership claim written (checked before reservation).                                                                                           | Hand over the Worker with its tag, pick another domain, or rename the package.                                                |
| Ownership claim collides with another repository                 | Failed record; existing resources unchanged; any sibling keys reserved in the same batch remain claimed to this deployable.                                                                                    | Rename the package or domain, or perform an owner-approved claim transfer.                                                    |
| Provisioning stops midway                                        | Created stores stay and Pulumi state records them; previous Worker still serves.                                                                                                                               | Re-run failed jobs.                                                                                                           |
| A D1 migration fails                                             | Earlier migrations stay applied; previous Worker still serves against that database.                                                                                                                           | Merge a fixed migration.                                                                                                      |
| Worker upload fails                                              | Migrations remain applied; check Cloudflare before retrying if the upload result was ambiguous.                                                                                                                | Re-run failed jobs once provider state is clear.                                                                              |
| Health check fails after Worker upload                           | Run and deployment record stay `failure` with attempted, previous, observed, and restored IDs. Automatic rollback runs when a previous version exists and the failed upload is still serving; migrations stay. | See rollback triage below; fix the cause and merge.                                                                           |
| Cron reconciliation fails after Worker upload                    | The run fails. Automatic version rollback requires verified schedule recovery.                                                                                                                                 | Inspect the Release summary before changing schedules or traffic.                                                             |
| Worker ownership tag cannot be confirmed                         | The job fails after verifying the deployment, health, and any declared cron schedules.                                                                                                                         | Verify the active deployment and ownership tag before retrying.                                                               |
| A Hetzner service or public health check fails                   | Run and deployment record stay `failure`. The previous slot serves and the candidate slot is removed; a failed first release leaves no route.                                                                  | Merge a fix.                                                                                                                  |
| Retiring the superseded Hetzner slot fails                       | The new revision serves, and the run and deployment record stay `failure` with the cleanup pending on the host.                                                                                                | Re-run failed jobs: the host finishes the cleanup before releasing.                                                           |
| Sigstore fails to sign provenance                                | Nothing published to npm.                                                                                                                                                                                      | Re-run failed jobs.                                                                                                           |
| npm rejects provenance                                           | Nothing published to npm.                                                                                                                                                                                      | Ensure `package.json` `repository` matches the GitHub repository.                                                             |
| npm rejects the OIDC publishing identity                         | Nothing published to npm.                                                                                                                                                                                      | Ensure `.github/workflows/deploy.yml` calls `publish-npm.yml@main` and run `pnpm setup-npm` (delete any expired trust first). |

Because D1 migrations apply before the new Worker uploads, migrations must remain backward-compatible with the serving version during upload, after a failed upload, and after an automatic rollback.

#### Handling failed health and rollback vs release failure

Check the Release job summary (exact outcome specs live in [src/domain/release-failure.ts](../src/domain/release-failure.ts) and [src/commands/release-rollback.ts](../src/commands/release-rollback.ts)) before acting:

- **Stopped before Worker upload or npm publish**: fix the reported cause; leave any created stores or applied migrations intact. If the upload or publish command itself errored mid-request, verify Cloudflare's active deployment or npm's registry before retrying.
- **Health or cron reconciliation failed with verified automatic rollback (`restored`)**: Cloudflare is already serving the exact previous version(s) and traffic split and answered healthy, while GitHub stays `failure` so the baseline does not advance. Do not re-run the broken commit; merge a fix.
- **Traffic restored with health unverified (`restored-health-unavailable`)**: Cloudflare confirms the previous versions and traffic split. Check the Release summary for the declaration lookup failure, then verify the restored Worker on its health path.
- **Health failed without verified rollback (`no-previous`, `drifted`, `restore-failed`, `restore-unverified`, `restored-unhealthy`)**: live traffic may still be unhealthy or modified concurrently. Inspect the attempted, previous, observed, and restored deployment IDs in the Release summary and verify Cloudflare and any applied D1 migrations before merging a fix.

- **Cron reconciliation unverified (`schedules-unverified`)**: inspect the active deployment and schedules before restoring either. If a write remains unconfirmed, it can still change schedules after the Release job ends.

### Reading evidence

Every job writes a GitHub step summary:

- `Discover` and `Plan` list every deployable, whether it deploys, why, and the program commit revision.
- Successful `Release` summaries report the address, commit, version, deployment ID, previous deployment, health status, bound stores, and the outcome for declared cron schedules (for Workers) or package, npm page, dist-tag, commit, and provenance link/status (for packages).
- Failed `Release` summaries report the cause, rollback facts and deployment IDs when triggered, and the next action.
- Each deployable's GitHub environment links directly to the live URL and the run.

`gh run view <run-id>` returns HTTP 404 for the ruleset-required `Checks` and `Deploy plan` because their workflow definitions live in this repository rather than the target repository. Query the REST endpoints directly instead:

```sh
# List workflow runs on a target repository
gh api /repos/<owner>/<repo>/actions/runs --jq '.workflow_runs[] | {id, name, path, status, conclusion, event}'

# Inspect jobs and step conclusions for a run
gh api /repos/<owner>/<repo>/actions/runs/<run-id>/jobs --jq '.jobs[] | {id, name, status, conclusion}'

# Read a job log (add --allow-escape-sequences if gh blocks ANSI output)
gh api /repos/<owner>/<repo>/actions/jobs/<job-id>/logs

# Read GitHub deployment records and statuses per deployable environment
gh api /repos/<owner>/<repo>/deployments --jq '.[] | {id, environment, sha, created_at}'
gh api /repos/<owner>/<repo>/deployments/<deployment-id>/statuses --jq '.[] | {state, description, environment_url, log_url}'
```

## Redirecting `www` to the zone apex

After a successful Worker or Hetzner application health check, Release configures the `www` address when the declared `domain` equals its Cloudflare zone name. Cloudflare returns HTTP 301 to the HTTPS apex with the request path and query string. The release reserves the `www` hostname in the existing R2 ownership store, stages the Cloudflare Single Redirect disabled, then enables it after publishing and verifying the proxied, originless `www` DNS record. A subsequent release reuses both resources. If a separate DNS writer wins the race to publish `www` or DNS creation otherwise fails, the staged rule stays disabled. After resolving the cause, the next release that deploys the application can complete it.

The platform skips the automatic redirect when the repository declares a Worker domain, Hetzner service route, or public bucket at that `www` address. It leaves existing `www` DNS records, wildcard DNS, a separate `www` zone, custom Worker domains, and claims held by a different deployable in place. It also skips provisioning if the zone already has another enabled Single Redirect, since Cloudflare uses the first match and that rule may cover `www`. It creates a missing phase ruleset or adds its own rule individually to the existing ruleset. An existing platform record or rule with unexpected settings requires operator review. Conflicts and Cloudflare errors appear as warnings and in the Release summary, and the healthy apex deployment succeeds. Resolve the specific conflict before the next deployment of that application. A fresh dispatch of a commit already recorded as successfully deployed skips Release.

Setting `www = false` prevents provisioning and disables an already managed rule on the next release. Release keeps the DNS placeholder and hostname claim. An operator can remove the retained DNS record and reassign the claim if `www` needs to serve something else.

For eligible zones, grant the Release Cloudflare token **Zone → Single Redirect → Edit**. The Rulesets API calls this permission **Dynamic URL Redirects Write**. This applies to the organization platform credential and to external repositories using their own Cloudflare token. Existing zone and DNS permissions are still required. [Cloudflare token permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/#zone-permissions) · [Single Redirects API](https://developers.cloudflare.com/rules/url-forwarding/single-redirects/create-api/)

For a canary release, use an authorized apex zone. Check HTTP and HTTPS requests to `www` with a nested path and a query string. Both should return `301` and the same HTTPS apex `Location`. Repeat the release to check for duplicate resources. Exercise an occupied `www` address and the opt-out on an owned redirect. The former should leave the existing address serving while the apex release succeeds. The opt-out should disable the owned rule and retain its DNS record.

## Setting up a repository

### Organization prerequisites

1. Active organization rulesets pointing at this repository's workflows on `main`: `Checks` and `Deploy plan` on pull requests targeting the default branch. `Checks` targets every repository of the organization except this one, which runs its own [.github/workflows/checks.yml](../.github/workflows/checks.yml) on its pull requests, and the canary repositories, whose dedicated ruleset is the one a test points at a branch. `Deploy plan` targets every repository.
2. An organization push ruleset restricting `.github/workflows/**` in every private repository, which only organization owners bypass.
3. For Worker and Hetzner releases, organization-level configuration consumed by [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) and validated in [src/domain/platform.ts](../src/domain/platform.ts): organization variables `NEXTNODE_DEPLOY_TAILSCALE_DEV_CLIENT_ID`, `NEXTNODE_DEPLOY_TAILSCALE_PROD_CLIENT_ID`, `NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID`, and `NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID`, plus organization secret `NEXTNODE_DEPLOY_INFISICAL_URL` (private tailnet MagicDNS HTTPS base URL), each with repository access set to all repositories so that no repository needs a grant. They are pointers, not credentials: each `release-*` job derives its Tailscale audience (`api.tailscale.com/<client-id>`) and dedicated tag (`tag:ci-dev`, `tag:ci-prod`), and the OIDC admission below decides which runs release.
4. OIDC admission on Tailscale Workload Identity Federation (one identity per GitHub environment (`development` and `production`), each bound to `repo:<org>@<orgId>/*:environment:<env>` and `job_workflow_ref` naming this repository's `.github/workflows/deploy.yml` at `refs/heads/main`) and on the self-hosted Infisical identity scoped to the organization, GitHub environments, the ref `refs/heads/main`, and the same `job_workflow_ref`.

### Per repository

1. Add the required `package.json` toolchain fields (`packageManager`, `engines.node`), check scripts, and each deployable's `nextnode.toml`.
2. `Checks` and `Deploy plan` reach the repository with no enrolment.
3. Add `.github/workflows/deploy.yml` with the exact text the `Deploy plan` summary shows ([src/domain/deploy-caller.ts](../src/domain/deploy-caller.ts)): `Deploy plan` refuses the pull request until it matches. The push ruleset lets only an organization owner commit it.
4. For Worker and Hetzner repositories, ensure the default branch is `main`, opt into GitHub's immutable OIDC subject format, and optionally run `pnpm setup-environments <path-to-project-checkout>` to lock the repository's GitHub Environments (`development`, `production`) to `main`-only branch policies. Gated production deploys only via manual `workflow_dispatch` on `main`.
5. For npm packages, set the package `repository` field and run `pnpm setup-npm <path-to-project-checkout>` on the branch declaring the version to publish (see [Setting up npm](#setting-up-npm)).

The merge that brings `deploy.yml` to the default branch deploys. No Cloudflare Worker, custom domain binding, D1 database, R2 bucket, or GitHub environment needs to be created by hand: the first release creates them.

### External repositories

Commit the generated `.github/workflows/nextnode.yml` alongside the repository's `package.json` and deployable `nextnode.toml` files. It runs `Checks` and `Deploy plan` on pull requests into `main`, handles releases from `main` pushes or production dispatches, and invokes npm Trusted Publishing on pushes. `Deploy plan` and the isolated release preflight validate the caller. Protect `main` and the workflow file with repository rules, require pull requests and the check conclusions, and restrict who can merge and dispatch.

```sh
project=/absolute/path/to/checkout
mkdir -p "$project/.github/workflows"
pnpm --silent setup-external --print-workflow > "$project/.github/workflows/nextnode.yml"
```

Run `pnpm setup-external "$project"` with the repository administrator's GitHub CLI session. It reads committed configuration without running the project and prints both credential options and the exact claims for Vault OIDC. `--configure` sets and verifies branch policies on the declared GitHub environments. `--verify` checks that the policies allow only `main`. GitHub requires a paid plan for these policies on a private repository. [GitHub environment availability](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

**Option A — Tailscale WIF and Infisical OIDC.** Set `NEXTNODE_DEPLOY_INFISICAL_URL` as a GitHub Actions secret. Configure Tailscale WIF for each declared environment using the printed issuer, `api.tailscale.com/<client-id>` audience, exact claims, and CI tag. Set the printed `NEXTNODE_DEPLOY_TAILSCALE_*_CLIENT_ID` variables. Configure the platform Infisical OIDC identity with audience `nextnode-deploy`, the exact subject and remaining claims, and read access to deployment credentials in `main`. For declared application secrets, use a separate project and identity with audience `nextnode-app-deploy` and read access to the matching Infisical environment. The release verifies that the HTTPS vault endpoint belongs to the active tailnet's MagicDNS peer map. To use NextNode's own tailnet or vault, obtain admission from the respective provider administrator. NextNode's provider policies control access to its resources.

**Option B — GitHub Actions secrets.** Leave `NEXTNODE_DEPLOY_INFISICAL_URL` unset. Set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` at repository or environment scope. Pulumi provisioning also needs `PULUMI_CONFIG_PASSPHRASE`. Hetzner needs `HETZNER_API_TOKEN`, `TS_OAUTH_CLIENT_ID`, and `TS_OAUTH_SECRET`. Authorize that OAuth client to create auth keys for the required CI and server tags and allow the CI tag to reach the server over Tailscale SSH. Workers in this mode need no tailnet connection. Supply required application secrets through `NEXTNODE_APP_SECRETS` as a JSON object mapping names to strings. A missing declared value fails the release before upload.

For external Hetzner deployments, commit `vps-assignments.json` at the repository root using the assignment schema in [the declaration guide](nextnode-toml.md#a-hetzner-application). The release reads that file at the deployed commit. The resulting VPS and its Pulumi stack are scoped to the repository's immutable ID and release environment. Cloudflare resource ownership claims still apply in both modes. External Worker releases only adopt an existing Worker or data store when it already has a matching ownership claim.

When migrating an existing external repository, remove its previous caller files in the same change that adds `nextnode.yml`. Update any required check rules, Tailscale and Infisical caller claims and audiences, and npm publisher workflow name for the new caller. Confirm provider admission with a development release before dispatching to a gated environment.

To revoke access, disable the repository's WIF and Infisical identities or revoke its provider tokens, then remove its Actions settings. Cancel in-flight jobs and revoke active sessions or ephemeral nodes as needed. Keep deployed resources and ownership claims until they are explicitly reassigned or cleaned up.

### Setting up npm

Run `pnpm setup-npm <path-to-project-checkout>` from a terminal in a checkout of this repository with dependencies installed ([src/commands/setup-npm.ts](../src/commands/setup-npm.ts)).

Before authorizing anything, `setup-npm` verifies that the repository is on GitHub, runs in an interactive terminal, and has its canonical caller invoking `NextNodeSolutions/infrastructure/.github/workflows/publish-npm.yml@main`. It discovers declared packages strictly by reading git-tracked `nextnode.toml` files and their adjacent `package.json` files — never running the project's package manager or scripts while the user's npm session is live.

For each declared package whose version is not yet on npm, `setup-npm`:

1. Creates the package if not yet registered by staging a placeholder release (`0.0.0-placeholder` under tag `placeholder`, which causes npm to create a public `0.0.0-stage` entry while leaving the staged placeholder unapproved and uninstallable). Because npm's public registry document can lag, creation is verified via `npm stage list`. Packages declaring either staging version are refused before staging.
2. Configures GitHub Actions Trusted Publishing for `<owner>/<repo>` and workflow `deploy.yml` for organization repositories or `nextnode.yml` for external repositories (empty environment) with direct publishing allowed (`--allow-publish`), unless matching trust already exists.
3. Re-lists trusted publishers and fails if the configuration is missing.

`setup-npm` runs npm in temporary empty directories using the caller's existing `npm login` session and stores no token. npm prompts once for browser two-factor approval; enabling npm's short 2FA skip option lets remaining packages in a workspace complete without repeated prompts.

npm expires a newly added trusted publisher if it does not perform a first publication within npm's validation window (`VALIDATION_HOURS` in [src/domain/npm-setup.ts](../src/domain/npm-setup.ts)), leaving a stale entry that rejects releases until deleted manually on npmjs.com. `setup-npm` therefore skips packages whose declared version is already published and prints the merge deadline for pending ones. Existing publishers with different claims do not block adding the package repository's publisher.

### Handing over an existing Worker

If a Worker created manually or by an older pipeline already exists in Cloudflare under the derived name before the platform has an ownership claim for it, the first release refuses to overwrite it:

1. Add the tag `nextnode:repository=<repository>` (lowercase repository name) to the Worker in Cloudflare. The refusal message prints the exact tag. Via the API, send `PATCH /accounts/<account>/workers/scripts/<worker>/script-settings` with all existing tags plus this tag (the endpoint replaces the full tag list).
2. Re-run the refused Release job. It reserves the ownership claim, uploads over the Worker, and keeps the owner tag.

Traffic continues on the old version until the upload replaces it, and any custom domain already attached to that Worker stays attached. A Worker under a different name is not taken over: the release creates a new Worker under the derived name, and a person removes the old one once traffic has moved.

## Trust boundary

| Trusted                                                                                                                               | Untrusted                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm publisher authorization` and `Release` jobs; the program at the workflow commit with locked dependencies; GitHub's event payload | The project: its code, dependencies and lifecycle scripts, `nextnode.toml`, `package.json`, package names, and every file produced by Build |

The boundary separates each repository from the platform and from every other repository. Packages within the same repository share one side of that boundary.

What the trusted side holds:

| Credential                                                           | Held by                                                                         | Lives                                                    | Reaches                                                                                            |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Read-only repository token                                           | `Plan`, `Discover`, `Build`                                                     | The job                                                  | Repository content, deployment records, and release-run proofs                                     |
| Repository token recording deployments                               | `Release`                                                                       | The job                                                  | The repository's deployment records                                                                |
| GitHub OIDC identity (`ACTIONS_ID_TOKEN_REQUEST_*`)                  | `Release` (program and Tailscale WIF), `npm publisher authorization`            | The job                                                  | Services that admit this run's OIDC claims                                                         |
| Ephemeral tailnet node (Workload Identity Federation)                | `Release` of a Worker or Hetzner application, after `deploy-verify` passes      | The job (logged out)                                     | Private vault endpoint and, for Hetzner, the assigned VPS                                          |
| Vault access token                                                   | `Release` of a Worker or Hetzner application                                    | Minutes                                                  | Either the platform's secrets or the repository's own application secrets in Infisical (read-only) |
| Cloudflare API token, account ID, and (when provisioning) passphrase | `Release` of a Worker or Hetzner application                                    | Stored in the vault                                      | The platform Cloudflare account and Pulumi state bucket                                            |
| PostgreSQL admin password and scoped R2 backup credentials           | `Release` of the Hetzner application and its PostgreSQL container               | Encrypted Pulumi state and root-owned host configuration | That application's PostgreSQL cluster and backup bucket                                            |
| Short-lived npm publish token                                        | `Release` of a package (and discarded after `npm publisher authorization` test) | Minutes                                                  | One npm package                                                                                    |
| Ephemeral Sigstore signing certificate and key                       | `Release` of a public package, inside the program only                          | Minutes                                                  | One signed provenance statement naming this run                                                    |

Because the Cloudflare token reaches the whole account, the program confines each project to its own resources:

- **A declaration names no resource.** Worker names, account IDs, D1 database names/IDs, and R2 bucket names are derived from the repository and package; any R2 binding whose derived name matches `nextnode-ci-state` is refused.
- **Takeover requires explicit handover.** An existing unclaimed Worker is refused unless tagged `nextnode:repository=<repository>`. Once claimed, every successful release maintains that tag.
- **Hostnames are taken only when free.** A custom domain is accepted only if already attached to this Worker or completely unclaimed (no other Worker and no `A`, `AAAA`, or `CNAME` record in an account zone; mail, verification, and certificate records remain untouched).
- **Ownership claims are atomic and non-expiring.** Create-only R2 records bind Worker, hostname, D1, and R2 names to immutable `<repositoryId>/<deployable>` owners before account mutations begin.
- **Tarballs publish only as declared by the commit.** Packed `name`, `version`, layout, and absence of `publishConfig` are verified before exchanging any npm token.

What crosses from untrusted jobs into trusted jobs, and how it is handled:

| What crosses                       | How it is taken                                                                                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DEPLOYABLE` matrix entry          | Treated as an untrusted request. Its target and sibling directories must stay inside the repository. The commit must derive the requested `name` and `kind` and supplies the public domains for linked URLs.                   |
| `NPM_PACKAGES` output (npm check)  | Validated as npm package names; `check-npm-publisher` only tests OIDC token exchange and discards returned tokens without writing or publishing.                                                                               |
| `nextnode.toml` and `package.json` | Re-read at `event.headSha` through GitHub's API, never from build artifacts. Unknown `nextnode.toml` keys are refused.                                                                                                         |
| Build artifacts                    | Treated strictly as data. Any entry other than a regular file or directory is refused. Worker bundles upload with `no_bundle: true`; migrations target only the deployable's databases; npm publishes with `--ignore-scripts`. |
| GitHub event (`GITHUB_EVENT_PATH`) | Written by GitHub and outside project control. Trusted jobs decide solely from this payload whether the run follows a push to the default branch.                                                                              |

How each channel to a credential is closed:

| Channel              | Closed by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project processes    | No project code runs in `npm publisher authorization` or `Release`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Tool environments    | `takeVariable` / `takeOptionalVariable` reads each token and vault variable once and deletes it from `process.env`. `deploy-verify` calls `dropRunIdentity()` before installing dependencies. Wrangler and npm receive minimal `toolEnvironment` maps (`PATH`, `HOME`, and explicit tool vars only). Pulumi inherits only the already-scrubbed job environment plus explicit vars. OIDC identity reaches no tool; npm receives pre-signed provenance.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Tool configuration   | Wrangler and npm run in fresh scratch directories with platform-written config passed explicitly (`--config`, `--userconfig`, `--registry`). Application secret values reach Wrangler in a file of its scratch directory and the VPS in the release request over Tailscale SSH, never in an argument or an environment variable of a process on the runner. Packed tarballs with `publishConfig`, stray paths outside `package/`, or anything other than one `package/package.json` are refused before requesting an npm token.                                                                                                                                                                                                                                                                                                                                                               |
| Spawned tools        | Wrangler uploads a finished bundle without building; npm publishes with `--ignore-scripts`; Pulumi runs an inline program written by this repository.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Program dependencies | Installed from this repository's lockfile using its pinned pnpm with `--frozen-lockfile --prod --ignore-scripts` after relocating out of the project tree. The Pulumi CLI is downloaded at a pinned version and verified against a pinned SHA-256 digest before unpacking. `Release` restores no Actions cache (`use-cache: 'false'` on Tailscale, no pnpm cache).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Shared disk          | Each trusted job runs on a fresh runner whose only project input is downloaded plain-file artifacts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Shell evaluation     | Values pass as decoded JSON and child-process argument arrays; no workflow `run:` line interpolates a project value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Log output           | Secrets, OIDC tokens, vault URL/hostname, tailnet suffix, and derived R2 secret keys are masked via `::add-mask::` before use. A secret value the vault returns is masked before its reply is validated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Network              | The self-hosted vault is reachable only over the private tailnet. `Release` joins the tailnet only after `deploy-verify` succeeds; the ephemeral node cleans up on job exit. Before minting an OIDC JWT for a pinned vault audience (`nextnode-deploy` for platform credentials, `nextnode-app-deploy` for application secrets), `Release` verifies that `NEXTNODE_DEPLOY_INFISICAL_URL` is a default-port HTTPS MagicDNS host (`<host>.<tailnet>.ts.net`, path `/` or `/api`) present in the live `tailscale status --json` peer map. Application secrets require a project and an identity other than the platform's. A secret is read as the literal shared value, with reference expansion and imports disabled, and refused unless the reply names the requested secret, environment, project, and `shared` type with its value visible. All API HTTP requests set `redirect: 'manual'`. |

For organization repositories, Tailscale Workload Identity Federation and Infisical admit runs strictly by GitHub OIDC token claims: organization, GitHub environment (`development`, `production`), and `job_workflow_ref` naming this repository's `.github/workflows/deploy.yml` at `refs/heads/main` (plus `push` event and `refs/heads/main` on Infisical). Non-credential pointers (`NEXTNODE_DEPLOY_TAILSCALE_*_CLIENT_ID`, `NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID`, `NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID`) come from organization `vars.*`, while `NEXTNODE_DEPLOY_INFISICAL_URL` is an organization `secrets.*` reference inside `Release` alone to keep the private endpoint masked in logs and out of this public repository. Vault audience (`nextnode-deploy`) and platform environment (`main`) are pinned in [src/domain/platform.ts](../src/domain/platform.ts). For organization application secrets, each repository's own Infisical identity admits only the claims listed under [Releasing a Hetzner application](#releasing-a-hetzner-application) and is a `Viewer` of that repository's project alone, so Infisical itself enforces the boundary between repositories. A job carries that `job_workflow_ref` only when it is a job of this repository's `deploy.yml` at `main`, whoever calls it; the jobs of `publish-npm.yml` and of any project-authored workflow carry another, which neither admits.

External repositories use the [canonical external caller and their chosen credential source](#external-repositories).

These stated limits remain by design:

1. Re-running an older run executes the program revision of its original attempt, so a fix merged later does not retroactively harden an old run.
2. Organization admission covers every repository in the organization whose default branch runs the canonical caller. An external repository can use its own provider accounts. Access to NextNode credentials depends on NextNode’s provider admission policies.
3. In GitHub Actions, repository-level secrets and variables override organization-level ones of the same name: a repository administrator who overrode both `NEXTNODE_DEPLOY_TAILSCALE_*` (to join an attacker-controlled tailnet) and `NEXTNODE_DEPLOY_INFISICAL_URL` (to a peer on that tailnet) could obtain a short-lived OIDC JWT scoped to that repository, though NextNode's private Infisical remains unreachable outside NextNode's tailnet and no NextNode credential is exposed.
4. In free self-hosted Infisical, a repository's project-level `Viewer` identity can read every environment of that repository's project. The trusted `Release` job, which runs no project code, therefore enforces the one-to-one mapping from GitHub environment to Infisical environment, and reads literal shared secrets without references or imports.

### Probes

Every security guarantee is checked by an attack that must fail after any change to a credentialed job, event decoding, or vault admission:

| Guarantee                                                                   | Probe                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only a push to the default branch deploys                                   | Push a branch whose `deploy.yml` also triggers on that branch. `Discover` asks for nothing, a `Release` started anyway refuses before credentials, and the vault and Tailscale refuse the run's identity.                                                                                                                                                                               |
| Competing repositories cannot reserve the same resource                     | Start concurrent create-only claims for the same name under different owners. Exactly one succeeds and the other refuses without replacing it.                                                                                                                                                                                                                                          |
| A tarball cannot configure authenticated npm                                | Pack a manifest carrying `publishConfig` (proxy/TLS settings), then a tarball with a clean `package/package.json` plus a stray `other/package.json`. Each refuses before requesting an npm token.                                                                                                                                                                                       |
| A project cannot bind the platform's state bucket                           | Declare an R2 binding whose derived name is `nextnode-ci-state`. `Discover` refuses with an annotation on `nextnode.toml` before any reservation.                                                                                                                                                                                                                                       |
| The vault admits the platform `Deploy` workflow alone                       | Run a repository-authored workflow on a push to `main` of an onboarded repository requesting a GitHub OIDC token for `nextnode-deploy` and posting to the vault login endpoint; the vault refuses it.                                                                                                                                                                                   |
| A project cannot change what deploys it                                     | Open a pull request that changes one line of `deploy.yml`. `Deploy plan` fails with an annotation on the file, and its summary shows the exact text to write.                                                                                                                                                                                                                           |
| A private repository's name stays out of the public log                     | Publish a package from a private repository. Its Release summary reports provenance as none and its log contains no signing step.                                                                                                                                                                                                                                                       |
| An old run deploys nothing over a newer commit                              | Re-run the `Release` job of an older run after a newer commit became the default-branch tip. It refuses before credentials and records nothing.                                                                                                                                                                                                                                         |
| Selection reaches only what changed                                         | In a workspace with a shared package feeding a deployable, merge a change to one deployable, then to the shared package. The first run releases only that deployable; the second releases its dependents.                                                                                                                                                                               |
| A deployment heals after interruption                                       | Cancel a `Deploy` run before its `Release`, then merge another change. The next run deploys everything since the last verified deployment.                                                                                                                                                                                                                                              |
| An application secret stays out of the log and the artifacts                | Release a canary Worker that lists a secret under `[secrets]` `required`. The upload step shows the binding as hidden, and the value appears in neither the job log nor the run's artifacts.                                                                                                                                                                                            |
| A repository cannot read another repository's application secrets           | On a canary, set `NEXTNODE_APP_INFISICAL_PROJECT_ID` and `NEXTNODE_APP_INFISICAL_IDENTITY_ID` to another repository's project and identity. Infisical refuses the login on the token's claims. Restore only the canary's own identity: Infisical refuses to read the other project. Set either variable to the platform's value: `Release` refuses before requesting an identity token. |
| An application identity admits only the repository's canonical `Deploy` run | Request a GitHub OIDC token for `nextnode-app-deploy` from a repository-authored workflow, from a non-`main` branch, and from another repository, and post each to the vault login endpoint with the application identity. The vault refuses each one on its claims.                                                                                                                    |
| A secret reference or import cannot carry a value across environments       | In a canary's `dev` environment, store a declared secret whose value is a reference to a `prod` secret. The release receives the literal reference text, never the `prod` value. Then declare a name that `dev` holds only through an import from `prod`: the release fails before mutating Cloudflare or the VPS.                                                                      |
| A failed Hetzner candidate takes no traffic                                 | Release a canary Hetzner application whose new image fails its health path. Requests to the public hostname answer from the previous revision throughout, and the run fails with the previous slot serving.                                                                                                                                                                             |
