import type { DeployEnvironment } from './environment.ts'

export const NEXTNODE_FILE = 'nextnode.toml'

export type Assets = {
	readonly directory: string
	readonly options: Readonly<Record<string, string>>
}

export type Cache = {
	readonly enabled: boolean
}

export type Database = {
	readonly binding: string
	readonly migrationsDirectory: string | undefined
}

export type Bucket = { readonly binding: string }

export type WorkerEnvironmentConfig = {
	readonly domain: string | undefined
	readonly www: boolean
	readonly variables: Readonly<Record<string, string>>
	readonly approval: boolean
}

export type WorkerDeclaration = {
	readonly kind: 'worker'
	readonly main: string | undefined
	readonly compatibilityDate: string
	readonly compatibilityFlags: readonly string[]
	readonly assets: Assets | undefined
	readonly cache: Cache | undefined
	readonly crons: readonly string[] | undefined
	readonly variables: Readonly<Record<string, string>>
	// Names only: a release reads each value from the repository's vault.
	readonly secrets: readonly string[]
	readonly databases: readonly Database[]
	readonly buckets: readonly Bucket[]
	readonly domain: string | undefined
	readonly www: boolean
	readonly healthPath: string
	readonly approval: boolean
}

export type WorkerFileDeclaration = Omit<
	WorkerDeclaration,
	'domain' | 'www' | 'approval'
> & {
	readonly environments: Readonly<
		Partial<Record<DeployEnvironment, WorkerEnvironmentConfig>>
	>
}

// Public only: a release asks the registry without a credential whether a version
// exists, and a restricted package would answer that it has none.
export const PACKAGE_ACCESSES = ['public'] as const
export type PackageAccess = (typeof PACKAGE_ACCESSES)[number]

export type PackageDeclaration = {
	readonly kind: 'package'
	readonly access: PackageAccess
}

export type HetznerService = {
	readonly name: string
	readonly context: string
	readonly dockerfile: string
	readonly port: number
	readonly route: { readonly hostname: string } | undefined
	readonly healthPath: string
	readonly dependsOn: readonly string[]
	readonly secrets: readonly string[]
	readonly generatedSecrets: readonly string[]
	readonly needsR2: boolean
	readonly needsPostgres: boolean
}

export type HetznerPostgres = {
	readonly backups: boolean
}

export type HetznerBucket = Bucket & { readonly hostname: string | undefined }

export type HetznerEnvironmentConfig = {
	readonly vps: string
	readonly hostname: string
	readonly www: boolean
	readonly services: readonly HetznerService[]
	readonly buckets: readonly HetznerBucket[]
	readonly variables: Readonly<Record<string, string>>
	readonly approval: boolean
}

export type HetznerDeclaration = {
	readonly kind: 'hetzner'
	readonly vps: string
	readonly hostname: string
	readonly www: boolean
	readonly services: readonly HetznerService[]
	readonly postgres: HetznerPostgres | undefined
	readonly buckets: readonly HetznerBucket[]
	readonly variables: Readonly<Record<string, string>>
	readonly approval: boolean
}

export type HetznerFileDeclaration = {
	readonly kind: 'hetzner'
	readonly postgres: HetznerPostgres | undefined
	readonly environments: Readonly<
		Partial<Record<DeployEnvironment, HetznerEnvironmentConfig>>
	>
}

export type Declaration =
	| WorkerDeclaration
	| PackageDeclaration
	| HetznerDeclaration

export type FileDeclaration =
	| WorkerFileDeclaration
	| PackageDeclaration
	| HetznerFileDeclaration
