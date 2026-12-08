import { decoder } from '../domain/decode.ts'

import { maskSecret } from './github.ts'

import type { OutputMap } from '@pulumi/pulumi/automation/index.js'
import type { CertificateMaterial } from '../domain/hetzner-release.ts'

export type AppResources = {
	readonly certificates: Readonly<Record<string, CertificateMaterial>>
	readonly generatedSecrets: Readonly<Record<string, string>>
	readonly objectStorage: Readonly<Record<string, string>>
	readonly postgresBackups: Readonly<Record<string, string>>
	readonly databasePasswords: Readonly<Record<string, string>>
}

const decode = decoder(message => new Error(`Pulumi Hetzner app: ${message}`))

function decodeCertificates(output: unknown): AppResources['certificates'] {
	return Object.fromEntries(
		Object.entries(decode.record(output, 'certificates')).map(
			([name, entry]) => {
				const material = decode.record(entry, `certificate of ${name}`)
				const certificate = decode.string(material, 'certificate')
				const privateKey = decode.string(material, 'privateKey')
				maskSecret(privateKey)
				return [name, { certificate, privateKey }]
			},
		),
	)
}

export function decodeResources(outputs: OutputMap): AppResources {
	const certificates = decodeCertificates(outputs.certificates?.value)
	const generatedSecrets = decode.stringRecord(
		outputs.secrets?.value,
		'generated secrets',
	)
	const databasePasswords = decode.stringRecord(
		outputs.databasePasswords?.value,
		'PostgreSQL passwords',
	)
	const storage = decode.record(
		outputs.objectStorage?.value,
		'object storage',
	)
	const objectStorage = decode.stringRecord(
		storage.application ?? {},
		'application object storage',
	)
	const postgresBackups = decode.stringRecord(
		storage.backups ?? {},
		'PostgreSQL backup storage',
	)
	Object.values(generatedSecrets).forEach(maskSecret)
	Object.values(databasePasswords).forEach(maskSecret)
	if (objectStorage.R2_SECRET_ACCESS_KEY)
		maskSecret(objectStorage.R2_SECRET_ACCESS_KEY)
	if (postgresBackups.R2_SECRET_ACCESS_KEY)
		maskSecret(postgresBackups.R2_SECRET_ACCESS_KEY)
	return {
		certificates,
		generatedSecrets,
		objectStorage,
		postgresBackups,
		databasePasswords,
	}
}
