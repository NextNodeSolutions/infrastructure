import { POSTGRES_ADMIN, POSTGRES_APP } from '../domain/hetzner-release.ts'
import { POSTGRES_BACKUP_BUCKET } from '../domain/resources.ts'

import type { AppResources } from '../adapters/pulumi-hetzner-output.ts'
import type { HetznerDeclaration } from '../domain/declaration.ts'
import type {
	RuntimePostgres,
	RuntimeService,
} from '../domain/hetzner-release.ts'

export type Runtime = {
	readonly postgres: RuntimePostgres | undefined
	readonly services: readonly RuntimeService[]
}

const ENVIRONMENT = 'nextnode'

function nonempty(
	values: Readonly<Record<string, string>>,
	key: string,
): string {
	const secret = values[key]
	if (typeof secret !== 'string' || secret.includes('\0'))
		throw new Error(`No usable value for ${key}`)
	return secret
}

function backupEnvironment(
	storage: AppResources['postgresBackups'],
): Readonly<Record<string, string>> {
	const bucket = nonempty(storage, `R2_BUCKET_${POSTGRES_BACKUP_BUCKET}`)
	return {
		WALG_S3_PREFIX: `s3://${bucket}/postgres`,
		AWS_ENDPOINT: nonempty(storage, 'R2_ENDPOINT'),
		AWS_REGION: 'auto',
		AWS_S3_FORCE_PATH_STYLE: 'true',
		AWS_ACCESS_KEY_ID: nonempty(storage, 'R2_ACCESS_KEY_ID'),
		AWS_SECRET_ACCESS_KEY: nonempty(storage, 'R2_SECRET_ACCESS_KEY'),
	}
}

function databaseOf(
	declaration: HetznerDeclaration,
	app: AppResources,
): RuntimePostgres | undefined {
	const { postgres } = declaration
	if (!postgres) return undefined
	return {
		backups: postgres.backups,
		environment: {
			POSTGRES_DB: ENVIRONMENT,
			POSTGRES_PASSWORD: nonempty(app.databasePasswords, POSTGRES_ADMIN),
			NEXTNODE_DATABASE_PASSWORD: nonempty(
				app.databasePasswords,
				POSTGRES_APP,
			),
			...(postgres.backups && backupEnvironment(app.postgresBackups)),
		},
	}
}

export function hetznerRuntime(
	declaration: HetznerDeclaration,
	app: AppResources,
	external: Readonly<Record<string, string>>,
	images: ReadonlyMap<string, string>,
): Runtime {
	const postgres = databaseOf(declaration, app)
	const services = declaration.services.map(service => {
		const { name, port, healthPath, route } = service
		const image = images.get(name)
		if (!image) throw new Error(`No image was staged for ${name}`)
		const values = [
			...service.secrets.map(
				key => [key, nonempty(external, key)] as const,
			),
			...service.generatedSecrets.map(
				key => [key, nonempty(app.generatedSecrets, key)] as const,
			),
		]
		const database = service.needsPostgres && {
			DATABASE_URL: `postgresql://${ENVIRONMENT}:${nonempty(app.databasePasswords, POSTGRES_APP)}@postgres:5432/${ENVIRONMENT}`,
		}
		return {
			name,
			port,
			image,
			healthPath,
			environment: {
				...declaration.variables,
				...(service.needsR2 && app.objectStorage),
				...database,
				...Object.fromEntries(values),
			},
			route: route
				? { ...route, certificate: app.certificates[route.hostname] }
				: undefined,
		}
	})
	return { services, postgres }
}
