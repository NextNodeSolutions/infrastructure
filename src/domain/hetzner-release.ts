import type { Zone } from './hostname.ts'

export type CertificateMaterial = {
	readonly certificate: string
	readonly privateKey: string
}

export type HetznerRoute = {
	readonly hostname: string
	readonly zone: Zone
	readonly mode: 'proxied' | 'dns-only'
}

export type PublicBucket = {
	readonly name: string
	readonly hostname: string
	readonly zone: Zone
}

export type RuntimePostgres = {
	readonly environment: Readonly<Record<string, string>>
	readonly backups: boolean
}

export const POSTGRES_ADMIN = 'postgres-admin'
export const POSTGRES_APP = 'postgres-app'

export type RuntimeService = {
	readonly name: string
	readonly image: string
	readonly port: number
	readonly healthPath: string
	readonly environment: Readonly<Record<string, string>>
	readonly route:
		| {
				readonly hostname: string
				readonly certificate: CertificateMaterial | undefined
		  }
		| undefined
}

export function hetznerRoute(hostname: string, zone: Zone): HetznerRoute {
	const labels = hostname.split('.').length - zone.name.split('.').length
	return { hostname, zone, mode: labels <= 1 ? 'proxied' : 'dns-only' }
}
