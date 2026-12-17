import type { Command } from './commands.ts'

// Supported Bend releases, pinned by version and SHA-256 digest per runner platform,
// matching the Pulumi CLI pinning model so CI never runs an unverified binary download.
export const BEND_VERSIONS = ['2.0.41'] as const
export type BendVersion = (typeof BEND_VERSIONS)[number]

const BEND_PLATFORMS = ['linux-x64', 'linux-arm64'] as const
type BendPlatform = (typeof BEND_PLATFORMS)[number]

export type BendArchive = {
	readonly archive: string
	readonly sha256: string
}

const BEND_RELEASES: Record<BendVersion, Record<BendPlatform, BendArchive>> = {
	'2.0.41': {
		'linux-x64': {
			archive:
				'https://github.com/bendlang/bend/releases/download/v2.0.41/bend-2.0.41-linux-x64.tar.gz',
			sha256: 'dd76436bd4f9fca944ca3a9afe5c4bfeb1d0049ec82186f174da470ffb73e25b',
		},
		'linux-arm64': {
			archive:
				'https://github.com/bendlang/bend/releases/download/v2.0.41/bend-2.0.41-linux-arm64.tar.gz',
			sha256: '1e4b6a30b60b5f0186d69230a3d1ffacf7fb01d00e40573880a0c44e6074ee00',
		},
	},
}

// The release tarball unpacks a bend/ tree keeping bin/bend beside bend2/ runtime files.
export const BEND_BIN_SEGMENTS = ['bend', 'bin'] as const

function isBendPlatform(platform: string): platform is BendPlatform {
	return BEND_PLATFORMS.some(supported => supported === platform)
}

export function bendArchive(
	version: BendVersion,
	platform: string,
): BendArchive {
	if (!isBendPlatform(platform)) {
		throw new Error(
			`Bend ${version} is pinned for ${BEND_PLATFORMS.join(', ')}, and this job runs on ${platform}`,
		)
	}
	return BEND_RELEASES[version][platform]
}

export function unpackBend(archive: string, directory: string): Command {
	return {
		program: 'tar',
		args: [
			'--extract',
			'--gzip',
			'--warning=no-unknown-keyword',
			'--file',
			archive,
			'--directory',
			directory,
		],
	}
}
