import { hasBuildScript } from './checks.ts'
import { buildCommands, pnpm } from './commands.ts'

import type { Command } from './commands.ts'
import type { Declaration, PackageAccess } from './declaration.ts'
import type { DeployEntry } from './deployable.ts'

// What a job installs of the program's own dependencies. The plain ones are the parser
// every reader of a nextnode.toml takes and the Sigstore client a package release signs
// with. Bundling, uploading and converging take the optional ones too.
export type InstallProfile = 'plain' | 'deploying'

const PROGRAM_INSTALL = [
	'install',
	'--frozen-lockfile',
	'--prod',
	'--ignore-scripts',
] as const

const INSTALL_PROFILES: Record<InstallProfile, Command> = {
	plain: pnpm(...PROGRAM_INSTALL, '--no-optional'),
	deploying: pnpm(...PROGRAM_INSTALL),
}

export function programInstall(profile: InstallProfile): Command {
	return INSTALL_PROFILES[profile]
}

// What a run gives each kind of deployable: the provider dependencies its build and its
// release install, whether its release opens the vault, and whether it publishes to npm.
const NEEDS_OF_KIND: Record<
	Declaration['kind'],
	Record<'build' | 'release', InstallProfile> & {
		readonly vault: boolean
		readonly npm: boolean
	}
> = {
	worker: {
		build: 'deploying',
		release: 'deploying',
		vault: true,
		npm: false,
	},
	package: { build: 'plain', release: 'plain', vault: false, npm: true },
	hetzner: { build: 'plain', release: 'deploying', vault: true, npm: false },
}

export function needsVault(kind: Declaration['kind']): boolean {
	return NEEDS_OF_KIND[kind].vault
}

export function publishesToNpm(kind: Declaration['kind']): boolean {
	return NEEDS_OF_KIND[kind].npm
}

export function installProfileOf(
	kind: Declaration['kind'],
	job: 'build' | 'release',
): InstallProfile {
	return NEEDS_OF_KIND[kind][job]
}

// The build of one deployable, through the same executor table the checks build with.
// A single package without a build script has nothing to build: its files are deployed.
export function deployableBuild(
	entry: DeployEntry,
	scripts: readonly string[],
): readonly Command[] {
	if (entry.executor === 'single' && !hasBuildScript(scripts)) return []
	return buildCommands({
		executor: entry.executor,
		packages: [entry.package],
	})
}

export function buildImage(
	context: string,
	dockerfile: string,
	archive: string,
): Command {
	return {
		program: 'docker',
		args: [
			'buildx',
			'build',
			'--platform=linux/amd64',
			'--output',
			`type=docker,dest=${archive}`,
			'--file',
			dockerfile,
			'--',
			context,
		],
	}
}

export function pack(destination: string): Command {
	return pnpm('pack', '--pack-destination', destination)
}

export function bundle(
	wrangler: string,
	config: string,
	directory: string,
): Command {
	return {
		program: wrangler,
		args: [
			'deploy',
			'--dry-run',
			'--config',
			config,
			'--outdir',
			directory,
		],
	}
}

export function applyMigrations(
	wrangler: string,
	config: string,
	database: string,
): Command {
	return {
		program: wrangler,
		args: [
			'd1',
			'migrations',
			'apply',
			database,
			'--remote',
			'--config',
			config,
		],
	}
}

export function upload(
	wrangler: string,
	config: string,
	message: string,
	secretsFile?: string,
): Command {
	return {
		program: wrangler,
		args: [
			'deploy',
			'--config',
			config,
			'--message',
			message,
			...(secretsFile ? ['--secrets-file', secretsFile] : []),
		],
	}
}

export type Publishing = {
	readonly name: string
	readonly access: PackageAccess
	readonly tag: string
	readonly registry: string
	readonly configuration: string
	readonly provenance: string | undefined
}

export function scopeRegistry(
	name: string,
	registry: string,
): readonly string[] {
	if (!name.startsWith('@')) return []
	return [`--${name.slice(0, name.indexOf('/'))}:registry=${registry}`]
}

// The tarball's own lifecycle scripts stay off: the release job runs nothing of the
// project. The registry is named on the command line, for the package's scope too: a
// setting the tarball carries replaces no setting the command line names. A signed
// provenance is handed over as a file, so npm signs nothing itself.
export function publish(tarball: string, publishing: Publishing): Command {
	const { registry, provenance } = publishing
	return {
		program: 'npm',
		args: [
			'publish',
			tarball,
			'--access',
			publishing.access,
			'--tag',
			publishing.tag,
			'--ignore-scripts',
			'--userconfig',
			publishing.configuration,
			`--registry=${registry}`,
			...scopeRegistry(publishing.name, registry),
			...(provenance ? ['--provenance-file', provenance] : []),
		],
	}
}
