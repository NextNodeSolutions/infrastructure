# nextnode.toml

What a project declares to be deployed: where the file lives, which keys are accepted, how the platform derives resource names, and how invalid declarations are caught. How a declaration turns into a live release is in [deployment.md](deployment.md).

## Where the file lives

```mermaid
flowchart TD
    A[Root package.json] -->|no pnpm-workspace.yaml| S[One nextnode.toml at the root]
    A -->|pnpm-workspace.yaml| W[One nextnode.toml beside each deployable package.json]
    S --> D[One deployable, named after the repository]
    W --> E[One deployable per file, named after the repository and the package]
```

One `nextnode.toml` declares one deployable: a Cloudflare Worker, a Hetzner application, or an npm package. A single-package repository places it at the repository root. A pnpm workspace places it beside each deployable workspace member's `package.json` and never at the root: a workspace root is a dependency of every member, so a root `nextnode.toml` is refused with an annotation on the file.

A repository with no `nextnode.toml` deploys nothing and its deployment runs end green. A repository that has a root `nextnode.toml` without a root `package.json` is refused because deployment jobs need `packageManager` and `engines.node`. The `package.json` beside each `nextnode.toml` provides the package's `name`, its optional `build` script, and (for npm packages) its `version`.

## Supported surface

The strict decoders in [src/domain/declaration.ts](../src/domain/declaration.ts), [src/domain/nextnode-toml.ts](../src/domain/nextnode-toml.ts), and [src/domain/nextnode-worker.ts](../src/domain/nextnode-worker.ts) define the exact accepted surface:

| Dimension         | Supported                                                                                                                                                                                                                                                                                                              | Refused or out of scope                                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environments      | Trunk-based from `main`: `production` (enabled by default, human-gated by default with `approval = false` opt-out), plus opt-in `dev` (`[environments.dev]`, auto). Local development uses Wrangler directly against `nextnode.toml` (`wrangler dev --config nextnode.toml`, `wrangler types --config nextnode.toml`). | Unknown `[environments.<name>]` tables (`preview`), CI preview deployments on pull requests, `approval` on `dev`.                                             |
| Cloudflare Worker | Code (`main`), static assets (`[assets]`), or both, with Workers Cache (`[cache]`), Cron Triggers (`[triggers]`), D1 (`[[d1_databases]]`), R2 (`[[r2_buckets]]`), plain `[vars]`, secret names (`[secrets]`), production `domain`, and `[deploy]` `health`.                                                            | Other Cloudflare bindings, secret values, explicit Worker/account/database/bucket names or IDs, bindings, `[cache]`, or `[triggers]` on a static-only Worker. |
| npm package       | Public packages (`[package]` with `access = "public"`) published via npm Trusted Publishing (OIDC), with Sigstore provenance on public repositories and omitted on private/internal ones.                                                                                                                              | Restricted/private npm packages, Worker keys in the same file, `publishConfig` in the packed manifest, stored npm tokens.                                     |

## A Worker

```toml
main = "src/worker.ts"
compatibility_date = "2026-11-01"

[assets]
directory = "dist"

[[d1_databases]]
binding = "DB"
migrations_dir = "migrations"

[[r2_buckets]]
binding = "BUCKET"

[secrets]
required = ["API_TOKEN"]

[triggers]
crons = ["*/5 * * * *"]

[environments.production]
domain = "api.example.com"

[deploy]
health = "/health"
```

Worker keys use Wrangler's own names and semantics so the same file drives local Wrangler commands (`wrangler types --config nextnode.toml` generates binding types with a warning only for the non-Wrangler `[environments]` and `[deploy]` tables). Every unknown key is refused.

| Key                                                         | Read as                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `main`                                                      | Worker script entry point, relative to the file's directory. Omit for a static-assets-only Worker.                                                                                                                                                     |
| `compatibility_date`                                        | Required date formatted `YYYY-MM-DD`.                                                                                                                                                                                                                  |
| `compatibility_flags`                                       | Optional list of Wrangler compatibility flags.                                                                                                                                                                                                         |
| `[assets]` `directory`                                      | Required when `[assets]` is present: static output directory produced by the build, inside the deployable.                                                                                                                                             |
| `[assets]` `binding`, `not_found_handling`, `html_handling` | Optional Wrangler asset configuration strings.                                                                                                                                                                                                         |
| `[cache]` `enabled`                                         | Optional boolean turning Cloudflare Workers Cache on or off for the Worker. Omit the table to leave caching unconfigured.                                                                                                                              |
| `[triggers]` `crons`                                        | Optional list of up to five distinct, single-line cron schedules in UTC. Each schedule uses five fields with digits and standard wildcard, range, list, or step operators. Requires `main` and applies to every enabled environment.                   |
| `[vars]`                                                    | Optional map of plain string variables safe to commit. A secret value never appears in `nextnode.toml`.                                                                                                                                                |
| `[secrets]` `required`                                      | Optional list of secret names in uppercase letters, digits and underscores. Each release uploads the values from the repository's vault or its external GitHub Actions secret as Worker secret bindings.                                               |
| `[[d1_databases]]` `binding`                                | D1 binding name; the platform provisions the database on first release and binds its ID automatically.                                                                                                                                                 |
| `[[d1_databases]]` `migrations_dir`                         | Optional migrations directory inside the deployable, applied remotely before each Worker upload.                                                                                                                                                       |
| `[[r2_buckets]]` `binding`                                  | R2 binding name; the platform provisions the bucket on first release and binds its name automatically.                                                                                                                                                 |
| `[environments.dev]` `domain`, `vars`                       | Optional opt-in development environment deployed automatically on every push to `main` under GitHub environment `development` and suffix `-dev`. Omit `domain` to serve on `workers.dev`. `[environments.dev.vars]` overrides root `[vars]`.           |
| `[environments.production]` `domain`, `vars`, `approval`    | Production environment (always enabled, bare name). `domain` is optional (omit to serve on `workers.dev`). `approval` defaults to `true` (deployed via manual `workflow_dispatch` on `main`); set `approval = false` to auto-deploy on push to `main`. |
| `[deploy]` `health`                                         | Optional HTTP path starting with `/` probed after upload. Defaults to `/` when omitted.                                                                                                                                                                |
| `[environments.<env>]` `www`                                | Set to `false` to opt out of the [automatic redirect](#www-redirects-for-zone-apexes).                                                                                                                                                                 |

Constraints enforced on Worker files:

- A Worker must declare `main`, `[assets]`, or both.
- Every declared path (`main`, `assets.directory`, `migrations_dir`) must stay inside the `nextnode.toml` directory (no leading `/`, no `\`, no `..`), and after the build must resolve inside that directory with links resolved. Asset and migration directories must contain only regular files and directories.
- Each `binding` must match uppercase letters, digits, and underscores, starting with an uppercase letter and ending with an uppercase letter or digit. Bindings must be unique across `[assets]` `binding`, `d1_databases`, `r2_buckets`, and `[secrets]` `required` combined, and a secret cannot share a name with a `[vars]` entry.
- A static-only Worker (without `main`) cannot declare `d1_databases`, `r2_buckets`, `[secrets]`, `[cache]`, or `[triggers]`.
- Worker name, Cloudflare account ID, database IDs/names, and bucket names are intentionally absent so no project file can target another project's resources.

When `[cache]` sets `enabled = true`, Cloudflare serves cacheable responses from the Worker's edge cache without running the Worker, following the response's `Cache-Control` headers, and the Worker can purge its own cache from code. By default the Worker version is part of the cache key, so each new deployment starts with an empty cache and never serves responses cached by a previous version.

Implement a `scheduled` handler for the declared jobs. A nonempty `crons` list replaces the schedule set. Set `crons = []` to clear it. An omitted `crons` key, including in an empty `[triggers]` table, leaves schedules unmanaged. To retire scheduled work, deploy `crons = []` to every enabled environment with the handler still present. After Release verifies the empty list in each environment, wait for the [Cloudflare propagation window](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration) before removing the handler or declaration. [Worker release and rollback](deployment.md#releasing-a-worker)

`[secrets]` `required` is Wrangler's own table, so `wrangler types` types each name and `wrangler dev` reads local values from `.dev.vars`. Configure the values using the [release credential source](deployment.md#external-repositories). For an external repository using GitHub Actions secrets, `NEXTNODE_APP_SECRETS` must map each required name to a string.

Use `wrangler d1 migrations apply <binding> --local --config nextnode.toml` for local D1 migrations. Wrangler uses the binding for local state when the platform-derived names and IDs are absent. Local `wrangler dev --config nextnode.toml` also uses the D1 and R2 bindings directly. Wrangler may warn about `[environments]` and `[deploy]` because the platform reads those tables. Use an environment variable or approved local secret tooling for declared secret values.

For a Rust Cloudflare Worker, place `nextnode.toml` beside the crate's `Cargo.toml` (defining a `[lib]` with `cdylib` and a `worker` dependency) and adjacent `package.json`, commit `Cargo.lock` at the Cargo workspace root, and set `main = "build/index.js"`. `Build` installs `wasm32-unknown-unknown` and the pinned `worker-build` matching the locked `worker` crate (see [src/domain/worker-build.ts](../src/domain/worker-build.ts)), puts `worker-build` on `PATH` for a declared `build` script, or runs `worker-build --release -- --locked` automatically when no `build` script is declared.

At release time, [src/domain/wrangler-config.ts](../src/domain/wrangler-config.ts) generates the full Wrangler configuration from the decoded declaration, the derived names, the provisioned D1 IDs, and the pre-bundled artifact (`no_bundle: true`, `find_additional_modules: true`, custom domain `routes` with `workers_dev: false` or `workers_dev: true` when no domain is declared, `preview_urls: false`, and `observability: { enabled: true }`).

## A Hetzner application

```toml
[deploy]
vps = "team-web"
health = "/healthz"

[environments.production]
domain = "web.example.com"

[hetzner]
port = 3000
```

For organization repositories, ask a platform maintainer to assign the immutable GitHub repository ID, allowed environments (`environments`), and per-environment application hostnames (`repositories.<repoId>.<env>`) in [vps-assignments.json](../vps-assignments.json). An external repository keeps the same configuration in its own root `vps-assignments.json` and uses its own provider credentials. A VPS may serve a single environment (`["production"]`) or share multiple environments (`["dev", "production"]`) on the same host with separate Tailscale server tags, Compose projects, Caddy fragments, and PostgreSQL volumes. Each enabled Hetzner `[environments.<env>]` requires a `domain` and resolves its VPS from `[environments.<env>].vps` or `[deploy].vps`. The platform selects its server type and location. Changing a deployed application's assignment requires an operator-led migration.

Use `[hetzner]` for a single service or `[hetzner.services.<name>]` for each service of an application. One exposed service serves `environments.production.domain`. An exposed service with `subdomain` serves that prefix below the application hostname. Each service needs an HTTP health endpoint, including services with `expose = false`.

| Key                            | Meaning                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context`, `dockerfile`        | Docker build context and Dockerfile below the deployable directory. The default context is `.` and the default Dockerfile is `Dockerfile` within it. |
| `port`, `health`               | Container HTTP port and health path. The service inherits `[deploy].health` when it omits `health`.                                                  |
| `depends_on`                   | Service names that must be healthy before this service starts.                                                                                       |
| `expose`, `subdomain`          | Serve the endpoint publicly when `expose` is true or omitted. Set `subdomain` to serve under a subdomain of the application hostname.                |
| `secrets`, `generated_secrets` | Environment variable names supplied by the release credential source or generated into encrypted Pulumi state.                                       |
| `needs`                        | List `r2` for application buckets and `postgres` for `DATABASE_URL` when `[hetzner.postgres]` is declared.                                           |
| `[[r2_buckets]]`               | Each entry has a `binding` and can set `public_subdomain` for a public bucket hostname beneath the application domain.                               |
| `[vars]`                       | String environment values provided to all services in this application.                                                                              |

Services reach each other by Compose service name and container port. The platform sets `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `R2_BUCKET_<BINDING>` for services that request R2. Environment keys must be uppercase and unique within each service.

Add `[hetzner.postgres]` for a PostgreSQL service with a persistent volume. Set `version = 18` or omit it. `backups` defaults to `true`, which enables WAL archiving, daily physical backups and daily logical dumps in a derived private R2 bucket. PostgreSQL has no public port. Services that request `postgres` get an application-role connection URL, and the PostgreSQL service alone receives the backup credentials.

## `www` redirects for zone apexes

Worker and Hetzner environments deployed on the apex of a Cloudflare zone automatically get an HTTP 301 from `www.<domain>` to `https://<domain>`. Both HTTP and HTTPS requests keep their path and query string. Set `www = false` in `[environments.<env>]` to opt out. Releases at a subdomain within a zone or on `workers.dev` have no managed `www` redirect. See the [release behavior and token scope](deployment.md#redirecting-www-to-the-zone-apex).

## Public URLs between applications

In a workspace with multiple applications, NextNode provides each environment's declared HTTPS URLs to Worker builds, to Workers with code as runtime bindings, and to Hetzner services as environment variables in that same environment. A workspace application named `@project/strapi` provides `STRAPI_URL` within each environment where it declares a domain, so `dev` never links to `production`. The platform removes the npm scope, uppercases the name, replaces dashes with underscores, and adds `_URL`. A name that starts with a digit or underscore receives an `APP_` prefix. A Worker served only on `workers.dev` provides no URL.

For an Astro workspace package named `web` and a Hetzner package named `strapi`, Astro can use `WEB_URL` for its canonical URL and the Worker can use `STRAPI_URL` for API calls. Strapi can use `STRAPI_URL` for its public URL and `WEB_URL` as an allowed CORS origin. Application code decides how to use the URLs. Declare the hostname once in each application's `[environments.production]`. NextNode refuses conflicts between generated URL names and declared runtime variables, bindings, or secrets.

## A package

```toml
[package]
access = "public"
```

A file with `[package]` publishes the package declared by the adjacent `package.json` and accepts no other top-level keys. That `package.json` must provide `name` and `version`. Only `access = "public"` is accepted because discovery queries the npm registry without credentials to check whether a version already exists, and a restricted package would appear absent.

During release:

- The packed tarball must stay in standard `pnpm pack` layout: plain paths under `package/` with exactly one `package/package.json` ([src/domain/packed-tarball.ts](../src/domain/packed-tarball.ts)).
- The packed `package.json` must not contain `publishConfig`, because the platform supplies all publishing configuration, and its `name` and `version` must match the commit's `package.json`.
- Each version is published once; a merge that does not bump `version` publishes nothing.
- Distribution tags follow [src/domain/dist-tag.ts](../src/domain/dist-tag.ts): prereleases publish under `next`; stable versions at or above the current `latest` (or first stable release) publish under `latest`; stable versions below `latest` publish under their major line (`latest-<major>`).

First-time npm workflow and Trusted Publishing setup are documented in [deployment.md](deployment.md#setting-up-a-repository).

## The names the platform derives

| Resource                                           | Derived name                                                                   |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| Single-package deployable                          | `<repository>` (lowercase)                                                     |
| Workspace deployable                               | `<repository>-<package-without-scope>` (lowercase, leading `@scope/` stripped) |
| Worker, GitHub environment, Pulumi stack, artifact | The deployable's name                                                          |
| D1 database or R2 bucket                           | `<deployable-name>-<binding>` (binding lowercased with `_` replaced by `-`)    |

Derived names use only lowercase letters, digits, and dashes and are capped at 63 characters (see [src/domain/deployable.ts](../src/domain/deployable.ts) and [src/domain/resources.ts](../src/domain/resources.ts)). Oversized names, two workspace packages that collapse to the same name after dropping scopes, and any R2 binding whose derived name matches the platform state bucket (`nextnode-ci-state`) are refused with an annotation on `nextnode.toml`.

Production uses the bare deployable name. Development takes the `-dev` suffix on the deployable name, Worker name, D1 databases, R2 buckets, Pulumi stack, GitHub deployment record environment, and Hetzner Compose project so existing production names never change.

## What a project declares vs what the platform validates

Validation happens in stages before anything live changes:

1. **Pull request (`Checks` Discover and `Deploy plan`)**: validates root `package.json` (`packageManager`, `engines.node` in [src/domain/toolchain.ts](../src/domain/toolchain.ts)) before installing, then strictly decodes every `nextnode.toml` ([src/domain/nextnode-toml.ts](../src/domain/nextnode-toml.ts)) and its resource plan ([src/domain/resources.ts](../src/domain/resources.ts)). Unknown keys, missing required fields, escaping paths, duplicate or malformed bindings, name collisions, and state-bucket collisions fail with file-scoped annotations.
2. **Build (`Deploy` or `Publish npm packages` Build)**: runs the deployable's `build` script (when declared), bundles the Worker or packs the npm tarball, verifies every declared path resolves inside the deployable, and refuses symlinks or special files in assets and migrations.
3. **Release pre-flight (`deploy-verify` in [src/commands/deploy-verify.ts](../src/commands/deploy-verify.ts))**: runs before joining the tailnet or requesting credentials. Re-verifies the push to the default branch, its live tip, the committed `nextnode.toml` and `package.json` via GitHub's API, and that the downloaded artifact contains only regular files and directories.
4. **Live release (`deploy-release`)**: checks account-side and registry invariants that only Cloudflare or npm can answer — hostname ownership and DNS conflicts, Worker handover tags, atomic R2 ownership claims, packed tarball layout and manifest match, and post-upload HTTP health.

Run `wrangler types --config nextnode.toml` and `wrangler dev --config nextnode.toml` alongside the project's declared check scripts to catch local configuration issues before opening a pull request.
