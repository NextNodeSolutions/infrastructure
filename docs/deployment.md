# Deployment

How a merge into a project's default branch becomes a Worker that answers or a package on the registry: which run starts, what each job holds, what gets deployed, and what a failure leaves. What a project writes to be deployed is in [nextnode-toml.md](nextnode-toml.md). The rules that keep it this way are in the root [AGENTS.md](../AGENTS.md).

## The standing pull request

```mermaid
sequenceDiagram
    autonumber
    participant P as Person
    participant G as GitHub
    participant D as Deploy run
    P->>G: merge a pull request into the default branch
    G->>G: the default branch moves, and the head of the standing pull request with it
    G->>D: start the required Deploy workflow on the standing pull request
    D->>D: deploy the commit the default branch now points at
```

A workflow that a ruleset requires starts on pull request events and on nothing else, and a project repository holds no workflow file that could listen to a push. So each repository keeps one pull request open for good, the standing pull request: from its default branch into `deployments`, a branch that never moves. Every merge into the default branch moves the head of that pull request, GitHub starts the `Deploy` workflow on it, and the run deploys the head commit, which is the commit on the default branch and never GitHub's merge of the two branches.

The alternative is one caller workflow per repository that listens to pushes. It costs the per-repository file that the rest of this repository exists to avoid, so it stays the fallback.

Nobody creates the standing pull request by hand. The `Deploy plan` workflow runs on every pull request into the default branch. Its second job creates `deployments` one commit behind the default branch and opens the standing pull request, when either is missing and a person opened the pull request from a branch of the repository. A ruleset forbids any update, deletion or forced push of `deployments`, so the standing pull request can never merge and its base never changes.

### Pull request life cycle

| Pull request                               | Workflows that run                    | What happens                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Normal PR (`<branch>` into default branch) | `Checks`, `Deploy plan`               | `Checks` verifies changed packages and cancels on a new push. `Deploy plan` reports what a merge would deploy and, on a person-opened same-repository PR when missing, opens the standing pull request. Neither workflow deploys or requests OIDC/vault credentials. |
| Merge into default branch                  | `Deploy` on the standing pull request | Moving the default branch updates the head of the standing pull request (`main` into `deployments`), queuing `Deploy` (never cancelled mid-flight) to build and release changed deployables.                                                                         |
| Any other PR into `deployments`            | `Deploy`                              | Discover fails immediately and instructs to close it. Nothing builds, deploys, or merges.                                                                                                                                                                            |

Runs of one repository queue behind each other and a run that started is never cancelled, because half a deployment is worse than a late one. A run still waiting can be replaced by a newer one, which loses nothing: a run deploys everything since the last deployment that succeeded.

| Situation                                                               | What happens                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The standing pull request is closed                                     | A merge deploys nothing, and nothing can say so at that moment, because a required workflow does not run when a pull request closes. The next pull request into the default branch reopens it with a warning, and the next merge catches up. |
| A merge made with a workflow's own token, such as a scripted auto-merge | GitHub holds the Deploy run until a maintainer approves it. The deployment waits, it is not lost.                                                                                                                                            |
| The first run after the standing pull request was opened                | Held the same way, since a workflow token opened it. Approve it, or let the next merge by a person deploy.                                                                                                                                   |
| A pull request from any other branch into `deployments`                 | Discover fails and says to close it. It deploys nothing and cannot merge.                                                                                                                                                                    |
| The default branch has a single commit                                  | Nothing can stand one commit behind it yet. The pull request after the first merge opens the standing one.                                                                                                                                   |
| The gap between the two branches grows with every merge                 | GitHub keeps starting the run. An organization administrator can lift the lock and delete `deployments`, and the next pull request recreates it one commit behind.                                                                           |

Holding a run that a workflow token caused is the closed side of a choice. Unattended merges, such as Dependabot auto-merge, therefore wait for one approval. The upgrade is a merger that uses the token of a GitHub App, whose events GitHub does not hold. It is not proven here and no such App exists.

## The jobs and what each holds

| Workflow      | Runs on                                | Job                            | What it does with the project                  | What it holds                                            |
| ------------- | -------------------------------------- | ------------------------------ | ---------------------------------------------- | -------------------------------------------------------- |
| `Deploy plan` | A pull request into the default branch | Plan                           | Reads its files, runs its package manager      | A token that only reads                                  |
|               |                                        | Open the standing pull request | Nothing: no checkout, no install               | A token that writes branches and pull requests           |
| `Deploy`      | The standing pull request              | Discover                       | Reads its files, runs its package manager      | A token that only reads                                  |
|               |                                        | Build, one per deployable      | Installs it, builds it, bundles it             | A token that only reads                                  |
|               |                                        | Release, one per deployable    | Nothing: no checkout, no install, no execution | A token that records deployments, and the run's identity |

The split is the security model. A job either runs the project or holds something that writes, never both. Plan says on each pull request what a merge would deploy and why, so the reviewer reads the deployment before approving the change.

On a pull request that is not the standing one, `Deploy` asks for no build and no release and ends green, and a Release job started anyway refuses before it reads anything.

## What a run deploys

A deployable is one `nextnode.toml` with the `package.json` beside it. It is named once, after the repository, and in a workspace after the repository and the package. That name is the Worker, the GitHub environment that records its deployments, the Pulumi stack that holds its resources and the artifact that carries its build.

```mermaid
flowchart TD
    A[A deployable at the commit] --> B{Its last deployment that succeeded}
    B -->|none| Y[Wanted]
    B -->|this commit| N[Skipped, with the reason in the summary]
    B -->|a newer commit| N
    B -->|a commit outside this history| Y
    B -->|an older commit| C{Does a change since then reach its package}
    C -->|yes| Y
    C -->|no| N
    Y --> P{A package whose version the registry already has}
    P -->|yes| N
    P -->|no, or a Worker| R[Built and released]
```

The baseline is per deployable and it is the last deployment that succeeded, read from GitHub's deployment records. Each success must name a GitHub run of the ruleset-required Deploy workflow with the same commit and a successful Release job for this deployable. A project-authored workflow cannot supply that proof. Records and statuses are paginated until a verified success or the end of history. A deleted proof causes another build, never a skipped release.

The pipeline keeps no release history of its own. A run that failed, was cancelled or never started therefore heals itself. Before requesting credentials, Release separately checks that its commit is still the default branch tip. A superseded run refuses even if deployment records are forged or deleted. A newer merge during a release queues behind that release and then deploys the newer commit.

A change reaches a package when it touches the package or one it depends on, transitively, through pnpm's own filter. A root file that every package reads reaches all of them, and a single-package repository is always reached. Unlike the checks, a deployment ignores no file: Markdown is content for a site.

A package is published once per version. A change that keeps the version publishes nothing, and the summary says to change the version.

## A Deploy run

```mermaid
sequenceDiagram
    autonumber
    participant D as Discover job
    participant B as Build jobs
    participant R as Release jobs
    participant G as GitHub
    D->>G: read the event and the last deployment of each deployable
    D->>B: the wanted deployables, as a matrix
    B->>B: install, build and bundle, each deployable on its own runner
    B->>G: upload what the build left, as plain files
    R->>G: download those files
    R->>G: verify standing PR, default branch tip, committed declaration and plain files
    Note over R,G: refused before connecting to the tailnet or requesting credentials unless all checks pass
    opt verified Worker release
        R->>R: join the private tailnet via OIDC workload identity federation
    end
    R->>G: record the deployment as in progress
    R->>R: release the Worker or publish the package
    R->>G: record success with the address, or failure with the cause
```

Builds run in parallel, one runner per deployable, and so do releases. One deployable failing stops no other.

A build runs the project's `build` script through the same executor the checks use, then stages what a release needs: the Worker's code as Wrangler bundles it without uploading and without an account, the assets directory, the migrations of each database, or the tarball that `pnpm pack` writes. A single package without a `build` script has nothing to build and its files are staged as they are. Declared source paths resolve inside the deployable, and asset and migration directories with links or special files are refused. Copying preserves a link created during the copy so Release can refuse it.

### Releasing a Worker

```mermaid
sequenceDiagram
    autonumber
    participant R as Release job
    participant V as Vault
    participant C as Cloudflare
    participant W as Worker address
    R->>V: log in with a token that names the run, read the platform credentials
    R->>C: read the Worker's tags, what holds the hostname and whether the Worker's name is reserved
    Note over R,C: refused when a Worker of that name exists that the repository neither reserved nor was handed, or the hostname serves something else
    R->>C: reserve resource names with create-only writes in the private state bucket
    opt the file binds databases or buckets
        R->>C: create the missing ones through Pulumi
    end
    R->>C: capture the active deployment and traffic distribution
    opt a database declares migrations
        R->>C: apply the migrations not applied yet
    end
    R->>C: upload the bundle and the assets with a configuration the platform wrote
    loop within 30s (or 180s on first hostname attachment)
        R->>W: request the health path
    end
    alt health check passed and active deployment matches upload
        R->>C: tag the Worker with its repository
    else health check failed and a previous deployment existed
        R->>C: confirm the failed uploaded version is still serving
        R->>C: restore the exact previous version(s) and distribution (without force)
        R->>C: read back the active deployment to verify the restored revision
        loop within 30s
            R->>W: verify the restored revision answers the health path
        end
    end
```

The release writes Wrangler's configuration itself. The file's own keys keep their meaning, the names and ids come from the repository, and the code is the bundle the build made, uploaded without being bundled again. So what serves is byte for byte what the Build job produced.

Databases and buckets go through Pulumi, with one project per repository and one stack per deployable, because they outlive a deployment and need a record of what exists. The state lives in a bucket of the platform's Cloudflare account, encrypted with a passphrase from the vault. A binding removed from the file leaves its database or bucket in the account for a person to delete: a release creates data stores and never deletes one. A binding added back takes its store back with its data: the release finds the store under the name its claim reserves and imports it into the stack instead of creating it again.

Before provisioning or uploading, the release reserves each Worker, hostname, database and bucket name in the private state bucket. A claim names the immutable GitHub repository id and the deployable. R2's [conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/#atomicity) create it only when absent, so competing repositories cannot both reserve a name. A retry by the same owner is accepted. An uncertain write fails the release instead of assuming the name is free.

Claims remain after a failed release or a removed binding. Reassigning a name requires a separate owner-approved operation, not an edit of `nextnode.toml`. These claims coordinate this pipeline, not manual account changes or other deployment systems.

Renaming the repository or a package renames its deployables, because every name derives from them. The next release deploys a new Worker, stack, databases and buckets beside the old ones, which keep serving and keep their data until a person deletes them. A declared domain stays reserved to the old Worker, so the release refuses it until that owner-approved operation moves it.

A deployment is done when what was deployed answers. Any answer below a client error counts, a redirect included. The health check has a 30-second budget from the first probe against the live release, extended up to 180 seconds only when attaching a custom hostname for the first time so its certificate can be issued. When replacing an existing deployment, consecutive healthy probes confirm the edge is serving the new version.

If the health check fails, the release policy automatically rolls back under the same workflow concurrency lock: it confirms the failed uploaded version is still actively serving, restores the exact captured previous version(s) and traffic distribution through Cloudflare's Workers Deployments API without `force`, reads back Cloudflare's active deployment to verify that revision and distribution are active, and verifies the health path responds again. The attempted release stays failed in GitHub and reports both the failed and previous/restored versions and deployment identifiers. A first deployment with no previous version, an active deployment that changed concurrently, or any restore or verification failure is reported explicitly. The previous serving version stays retained in Cloudflare, and applied database migrations are never reverted.

### Publishing a package

```mermaid
sequenceDiagram
    autonumber
    participant R as Release job
    participant S as Sigstore
    participant N as npm registry
    R->>R: read the name and version the tarball carries
    Note over R,N: refused unless they are the name and version the commit declares
    R->>N: trade a token that names the run for a token of this one package
    opt the repository is public
        R->>S: trade a token that names the run for a certificate, sign the provenance
        S-->>R: the signature, recorded in the public transparency log
    end
    R->>N: publish the tarball with its signed provenance, its lifecycle scripts off
    Note over R,N: npm lists the version once it has processed it, and the release does not wait
```

The registry stores no token for the platform and the vault holds none. Each package names its repository and the `Deploy` workflow as its trusted publisher, set once by a person through the setup command below, and the registry trades the run's identity for a token that publishes that package alone for a few minutes. A package release never logs in to the vault.

A package from a public repository is published with provenance: a statement signed for this run that names the repository, the commit and the workflow behind the tarball. The program signs it and hands npm the signed file, so npm never holds a token that names the run. A package from a private or internal repository is published without provenance, because the transparency log is public and would carry the repository's name, and because the registry admits provenance from a public repository only. The release summary says which.

### The states of a deployment

```mermaid
stateDiagram-v2
    state "Refused, nothing recorded" as Refused
    state "In progress" as InProgress
    state "Failed, the previous version serves" as Unchanged
    state "Failed, rolled back to the previous version" as RolledBack
    state "Failed, first deployment or rollback incomplete" as Unhealthy
    state "Succeeded, the next baseline" as Serving
    [*] --> Requested
    Requested --> Refused: another pull request, another name, a link among the files, a newer commit deployed
    Requested --> InProgress: recorded on GitHub
    InProgress --> Unchanged: refused or failed before the upload
    InProgress --> RolledBack: health check failed, restored and verified previous version
    InProgress --> Unhealthy: health check failed, no previous version or rollback failed
    InProgress --> Serving: uploaded and answering
    Refused --> [*]
    Unchanged --> [*]
    RolledBack --> [*]
    Unhealthy --> [*]
    Serving --> [*]
```

Every failed state leaves the baseline where it was. Merging a fix, or re-running the failed jobs of the run, deploys everything since the last success. A re-run of the failed Release jobs uploads the build the run kept, for as long as the workflow keeps its artifacts; past that, re-run all jobs.

### What a failure leaves

| Outcome                                                              | What is left                                                                                                                                                                                                                                                                                                                                                              | Next action                                                                                      |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A `nextnode.toml` or its `package.json` is refused                   | Discover fails with an annotation on the file that names the key. Nothing is built.                                                                                                                                                                                                                                                                                       | Fix the file.                                                                                    |
| A build fails                                                        | That deployable is not released. The others are.                                                                                                                                                                                                                                                                                                                          | Fix the build.                                                                                   |
| The release is refused before it records anything                    | Nothing changed anywhere.                                                                                                                                                                                                                                                                                                                                                 | What the message says.                                                                           |
| A run is started after another commit becomes the default branch tip | It refuses before dependency installation or credentials and records nothing. What serves is unchanged.                                                                                                                                                                                                                                                                   | Nothing.                                                                                         |
| The vault refuses the login                                          | A failed deployment record. Nothing changed in Cloudflare.                                                                                                                                                                                                                                                                                                                | The run is not the `Deploy` workflow on the standing pull request.                               |
| Another repository deploys the Worker, or the hostname is taken      | A failed record. Existing Workers, DNS and data stores stay unchanged. Any new ownership claims remain.                                                                                                                                                                                                                                                                   | Rename the package, or choose another domain.                                                    |
| Provisioning stops midway                                            | What was created stays and the state records it. The previous version serves.                                                                                                                                                                                                                                                                                             | Re-run the failed jobs.                                                                          |
| A migration fails                                                    | The migrations applied before it stay applied. The previous code serves on that database.                                                                                                                                                                                                                                                                                 | Merge a fixed migration.                                                                         |
| The upload fails                                                     | The migrations are applied. The previous version serves.                                                                                                                                                                                                                                                                                                                  | Re-run the failed jobs.                                                                          |
| The health path does not answer                                      | The run is recorded as failed and reports both versions. When a previous deployment existed and the failed upload is still serving, traffic is restored to the exact previous version(s) and distribution (without `force`) and verified in Cloudflare and over HTTP. A first deployment or a restore failure is surfaced explicitly. Applied migrations remain in place. | Fix the cause and merge the fix (or inspect Cloudflare first if rollback could not be verified). |
| Sigstore does not sign the provenance                                | Nothing is published.                                                                                                                                                                                                                                                                                                                                                     | Re-run the failed jobs.                                                                          |
| The registry refuses the provenance                                  | Nothing is published.                                                                                                                                                                                                                                                                                                                                                     | Make the package's `repository` field name the repository.                                       |
| The registry trusts no publication from the run                      | Nothing is published.                                                                                                                                                                                                                                                                                                                                                     | Run `pnpm setup-npm`, as the message says. Delete an expired trust first.                        |

Migrations are applied before the code that needs them, so a migration must also suit the version that still serves while the upload runs, after a failed upload, and after an automatic rollback.

#### Handling failed health and rollback vs release failure

Distinguish three cases from the Release job summary before acting (the exact rollback outcomes and messages live in [src/domain/release-failure.ts](../src/domain/release-failure.ts) and [src/commands/release-rollback.ts](../src/commands/release-rollback.ts)):

- **Release failed before traffic moved** (preflight refusal, Tailscale/vault error, ownership or hostname refusal, Pulumi provisioning error, migration error, upload error, or npm/Sigstore failure): the previous Worker version still serves (or nothing was published to npm). Fix the reported cause or re-run the failed jobs when the cause was transient; created stores and migrations already applied remain in place.
- **Health failed with verified automatic rollback**: Cloudflare is already back on the previous version(s) and traffic distribution and answered healthy, while the GitHub Deploy run and deployment status stay `failure` so the last successful deployment remains the baseline. Do not re-run the broken commit; fix the code or health endpoint and merge a fix.
- **Health failed without verified rollback** (first deployment with no previous version, concurrent drift, or a restore or post-rollback health failure): live traffic may still be unhealthy or changed outside this run. Read the attempted, previous, observed, and restored version and deployment IDs in the Release job summary and inspect Cloudflare (and any applied D1 migrations, which are never reverted automatically) before merging a fix.

### Reading evidence

Each job writes a summary. Discover lists every deployable with whether it deploys and why, and names the revision of the program that decided. A release that succeeded gives the address, the commit, the version, the deployment identifier, the previous deployment and what answered the health path, or the package, its page and its provenance. A release that failed gives the cause, both attempted and previous/restored versions and deployment identifiers when a health check triggered rollback, and the next action. GitHub's environment of each deployable shows what serves, with a link to the address and to the run.

When inspecting runs from the CLI with `gh`, note that `gh run view <run-id>` returns HTTP 404 on ruleset-required workflows because the workflow definition lives in this repository rather than the target repository. Query the REST endpoints directly instead:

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

## Setting up a repository

### Organization prerequisites (once per organization)

1. Three active organization rulesets pointing at this repository's workflows on `main`: `Checks` on pull requests, `Deploy plan` on pull requests, and `Deploy` on `deployments` (with updates, deletions, and force-pushes blocked on `deployments`).
2. For Worker releases, organization-level configuration consumed by [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) and validated by [src/domain/platform.ts](../src/domain/platform.ts): organization variables `NEXTNODE_DEPLOY_TAILSCALE_CLIENT_ID`, `NEXTNODE_DEPLOY_TAILSCALE_AUDIENCE`, `NEXTNODE_DEPLOY_TAILSCALE_TAGS`, `NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID`, and `NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID`, plus organization secret `NEXTNODE_DEPLOY_INFISICAL_URL` (private tailnet MagicDNS HTTPS endpoint).
3. OIDC admission on both Tailscale Workload Identity Federation and the self-hosted Infisical identity scoped to the organization, pull request event, standing pull request branches (`main` into `deployments`), and `.github/workflows/deploy.yml` on `main`.

### Per repository

1. The repository's root `package.json` declares what the checks already need, and each deployable has its `nextnode.toml`.
2. An organization administrator adds the repository to the include list of the `Checks` ruleset and, for any repository that deploys Workers or publishes npm packages, both the `Deploy plan` ruleset and the `Deploy` ruleset (which locks `deployments`). A repository that only publishes packages needs both deploy rulesets as well: a publication is a release. For a repository that deploys Workers, also grant it access to the `NEXTNODE_DEPLOY_*` organization variables and secret when they are scoped to selected repositories.
3. The next pull request into the default branch that a person opens creates `deployments` and the standing pull request. Its first run waits for one approval.
4. A repository that deploys a Worker has a default branch named `main` and the token subject format with immutable ids, which GitHub gives every repository created recently and which an older one opts into in its settings. The vault admits on both.
5. A package needs its trusted publisher before the first release that publishes it, and the registry attaches one only to a package that exists and only after a person approves with two-factor authentication. A person with publishing rights on the scope sets it up once per package, from a checkout of this repository with its dependencies installed, in a terminal: `pnpm setup-npm <checkout of the repository>`, on the branch that declares the version to publish. See [Setting up npm](#setting-up-npm). The package's `repository` field names the repository, which the registry checks against the provenance.

Nothing else is created by hand. The first release creates the Worker, its hostname, its databases and buckets and its GitHub environment.

### Setting up npm

`pnpm setup-npm` takes every package that the repository's `nextnode.toml` files declare and whose declared version is not on npm yet. For each one it:

1. Creates the package when the registry has no such name, by staging a placeholder version. npm then shows a public `0.0.0-stage`, and the staged `0.0.0-placeholder` behind it is never approved, so nothing installs it. npm's public listing can take minutes to show the new package, so the command confirms it through npm's list of stages instead, and a placeholder still staged from an earlier run counts as created. Staging takes both versions for good, so a new package that declares either is refused before anything is created.
2. Makes `deploy.yml` of the repository the package's trusted publisher, with direct publishing allowed, unless that trust exists already.
3. Lists the trust again and fails when it is missing.

It runs npm with the person's own session, in an empty directory, and stores no token. npm asks for one approval in the browser, which works only in a terminal, so the command refuses to start elsewhere. On npm's page, the option that skips two-factor authentication for 5 minutes lets the other packages pass without asking again. To find the declared packages it reads files only, the `nextnode.toml` files git tracks and the `package.json` beside each, so nothing of the project runs while the person's session is live.

The registry lets a new trust publish for two days. A trust that has published nothing by then expires, stays listed, and refuses every release until a person deletes it in the package's settings on npmjs.com. The command therefore skips a package whose declared version is already on npm, and names the deadline for the others: merge the branch before it, so its Deploy run publishes and validates the trust. The registry also keeps one trust per package. A package trusted by another workflow is refused with the command that revokes that trust, for a person who decides the `Deploy` workflow replaces it.

### Moving a Worker from core

A Worker made by hand or by core's old pipeline may already serve under the name the repository derives. The first release refuses it until a person hands it over:

1. Add the tag `nextnode:repository=<repository>`, with the repository's name in lowercase, to the Worker in Cloudflare. The refusal names the exact tag. Through the API it is `PATCH /accounts/<account>/workers/scripts/<worker>/script-settings` with the Worker's current tags plus this one, since the call replaces the list.
2. Re-run the refused release. It reserves the name, uploads over the Worker and keeps the tag.

The old version serves until the release replaces it, and a custom domain already attached to that Worker stays attached. A Worker under another name is not moved: the release creates a new one, and a person deletes the old one once traffic has moved.

## Trust boundary

| Trusted                                                                                                                                                     | Untrusted                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| The Release job and the job that opens the standing pull request, the program at the workflow's commit with its locked dependencies, the event GitHub wrote | The project: its code, its dependencies and their lifecycle scripts, its `nextnode.toml`, its package names, and every file its build leaves |

The boundary stands between a repository and the platform, and so between one repository and another. Two packages of one repository are one side of it.

What the trusted side holds:

| Credential                                                      | Held by                                              | Lives                | Reaches                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------- | -------------------- | --------------------------------------------------------------- |
| A repository token that only reads                              | Plan, Discover, Build                                | The job              | Repository content, deployment records and release-run proofs   |
| A repository token that writes branches and pull requests       | Open the standing pull request                       | The job              | The repository                                                  |
| A repository token that records deployments                     | Release                                              | The job              | The repository's deployment records                             |
| The run's identity, which asks GitHub for tokens naming the run | Release, inside the program and Tailscale WIF        | The job              | Any service that admits this run                                |
| An ephemeral tailnet node (Workload Identity Federation)        | Release of a Worker, after pre-flight verification   | The job (logged out) | The private self-hosted vault endpoint permitted by tailnet ACL |
| The vault's access token                                        | Release of a Worker                                  | Minutes              | The platform's secrets, read only                               |
| The Cloudflare token and, when provisioning, state passphrase   | Release of a Worker                                  | Stored in the vault  | The whole Cloudflare account, and every project's state         |
| A registry token                                                | Release of a package                                 | Minutes              | One package                                                     |
| A signing certificate for the run, with its key                 | Release of a public package, inside the program only | Minutes              | A signature that names this run                                 |

The Cloudflare token reaches the whole account, so the program is what confines a project to its own resources:

- **A file names no resource.** It has no key for a Worker name, an account, a database id or a bucket name. The program derives every name from the repository and the package, and refuses a binding whose derived name is the platform's state bucket.
- **A release takes over only a Worker it was handed.** A Worker that exists before its name is reserved, made by hand or by another pipeline, is refused unless a person tagged it `nextnode:repository=<repository>`. A Worker whose name the repository already reserved needs no tag, and every release tags its Worker with its repository as a label. Two repositories can derive the same name, and the account has one namespace for all of them.
- **A hostname is taken only when nothing holds it**: no other Worker and no A, AAAA or CNAME record, in a zone of the account. Mail and verification records stay beside the Worker.
- **Names are reserved before account changes.** Create-only R2 records bind Worker, hostname, database and bucket names to an immutable repository id and deployable. Reservations do not expire, so a slow release cannot lose its reservation to another project.
- **A tarball is published only as the package and version the commit declares.**

What crosses from the project into the Release job, and how it is taken:

| What crosses                       | How it is taken                                                                                                                                                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The matrix entry Discover wrote    | As a request. Its directory must be a path inside the repository, and the name must be the one the commit derives for that directory.                                                                                        |
| `nextnode.toml` and `package.json` | Read again at the commit through GitHub's API. Unknown `nextnode.toml` keys are refused. Manifest fields needed for deployment are decoded. Neither is read from the build's files.                                          |
| The files the build left           | As data. Anything that is neither a file nor a directory is refused. The bundle is uploaded without being bundled, the migrations run against the deployable's own databases, the tarball is published with its scripts off. |
| The event                          | GitHub wrote it and the project cannot. The jobs that hold something decide from it alone which pull request they serve.                                                                                                     |

How each channel to a credential is closed:

| Channel                        | Closed by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The project's own processes    | None runs in a job that holds something that writes. That closes the environment, the process tree, sourced files and privilege at once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| The environment of a tool      | The program reads each token and vault variable once and removes it from its own environment. `deploy-verify` drops the run's OIDC variables before installing dependencies. Wrangler and npm start with the variables the program names and no other. Pulumi's SDK hands its CLI the job's remaining variables beside the ones the program names, and none of them is a token by then. The run's identity reaches no tool, and npm receives the provenance already signed.                                                                                                                                                                                                                                                                                                                                                                            |
| Configuration a tool reads     | Wrangler and npm run in a directory the program made, on a configuration the program wrote and names explicitly. A packed manifest carrying `publishConfig` is refused before any registry token is requested, and so is a tarball holding anything but plain paths under `package/` or other than one `package/package.json`, because npm reads whichever manifest lands last at its root.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| What a tool spawns             | Wrangler uploads a finished bundle and runs no build command. npm publishes with lifecycle scripts off. Pulumi runs a program the platform wrote.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The program's own dependencies | Installed from the program's lockfile, by the pnpm its manifest pins, with lifecycle scripts off, after the program left the project tree. The Pulumi CLI is downloaded at the version the program pins and installed only when its archive matches the pinned digest. The Release job restores no cache (including Tailscale binary caching disabled).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Shared places                  | The Release job starts on a fresh runner. The only thing of the project on its disk is the downloaded files, and the program works in directories it creates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Shell evaluation               | Every value travels as JSON that a decoder reads or as an element of an argument array. No `run` line names a project value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Output                         | Every credential is masked before use and none is printed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Network                        | The self-hosted vault is reachable only over the private tailnet. Release joins the tailnet only after `deploy-verify` proves the same-repo standing pull request, live default-branch tip, committed Worker declaration and plain-file artifact; the ephemeral node (`ephemeral=true`, `--state=mem:`) logs out and cleans up on job exit. Before minting an OIDC token for the pinned vault audience (`nextnode-deploy`), Release validates that `NEXTNODE_DEPLOY_INFISICAL_URL` is a default-port HTTPS Tailscale MagicDNS host (`<host>.<tailnet>.ts.net`) with path `/` or `/api` that appears in the live `tailscale status --json` peer map of the connected tailnet, and all API HTTP requests set `redirect: 'manual'` so redirects never forward OIDC assertions or bearer tokens. The jobs that run the project hold nothing worth sending. |

Both Tailscale Workload Identity Federation and the self-hosted vault admit a run by the claims of the token GitHub signs for it, never by a stored secret: the organization, the pull request event, the two branches of the standing pull request, and this repository's `Deploy` workflow file on its default branch as the run's workflow. Non-credential runtime pointers (`NEXTNODE_DEPLOY_TAILSCALE_CLIENT_ID`, `NEXTNODE_DEPLOY_TAILSCALE_AUDIENCE`, `NEXTNODE_DEPLOY_TAILSCALE_TAGS`, `NEXTNODE_DEPLOY_INFISICAL_IDENTITY_ID`, `NEXTNODE_DEPLOY_INFISICAL_PROJECT_ID`) are supplied as GitHub organization variables (`vars.*`), while the private tailnet vault URL (`NEXTNODE_DEPLOY_INFISICAL_URL`) is supplied as a GitHub organization secret (`secrets.*`) inside `Release` alone so it stays masked in logs and out of this public repository. The vault OIDC audience (`nextnode-deploy`) and environment (`main`) stay pinned in code so no repository can redirect token minting to another service's audience. Every pull request of a repository shares one token subject, so the subject alone would admit too much. The workflow claim is what a project cannot forge, because only a ruleset can make another repository's file the workflow of a run.

Three limits are stated rather than closed. A re-run uses the program of its first attempt, so a run older than a fix is not protected by it. Adding a repository to the ruleset is what admits it to the vault, so the include list is an access list. And in GitHub Actions, repository-level secrets and variables override organization-level ones of the same name: a repository administrator who overrides both `NEXTNODE_DEPLOY_TAILSCALE_*` (to join an attacker-owned tailnet) and `NEXTNODE_DEPLOY_INFISICAL_URL` (to a peer on that tailnet) could receive a short-lived GitHub OIDC JWT for `nextnode-deploy` scoped to that repository, though NextNode's private Infisical remains unreachable outside NextNode's tailnet and no NextNode Cloudflare credential is disclosed.

### Probes

A guarantee is checked by an attack that must fail, on the canaries, after any change to these jobs.

| Guarantee                                               | Probe                                                                                                                                                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Only the standing pull request deploys                  | Open a pull request from another branch into `deployments`. Discover fails, no build and no release start, no deployment is recorded.                                                                  |
| Competing repositories cannot reserve the same resource | Start concurrent create-only claims for the same name under different owners. Exactly one succeeds and the other refuses without replacing it.                                                         |
| A tarball cannot configure authenticated npm            | Pack a manifest with `publishConfig` containing proxy and TLS settings, then a clean `package/package.json` followed by an `other/package.json` carrying them. Each refuses before requesting a token. |
| A project cannot bind the platform's state bucket       | Declare an R2 binding whose derived name is the state bucket. Discover refuses with an annotation on the file, before any reservation.                                                                 |
| The vault admits the Deploy workflow alone              | The single-package canary keeps a workflow of its own that asks for the Deploy login and passes only when the vault refuses.                                                                           |
| A private repository's name stays out of the public log | Publish from the workspace canary. Its summary gives the provenance as none and its log has no signing step.                                                                                           |
| An old run deploys nothing over a newer commit          | Re-run the failed or finished Release job of an older run after a newer one succeeded. It refuses and records nothing.                                                                                 |
| A selection reaches only what changed                   | Merge a change to one app of the workspace canary, then to its shared package. The first releases that app, the second its dependents.                                                                 |
| A deployment heals                                      | Close the standing pull request, merge, open a pull request. The warning appears, the standing pull request is reopened, the next merge deploys.                                                       |
