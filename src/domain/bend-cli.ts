import type { Command } from './commands.ts'

// Each Bend release pins the Lean version that builds its BendTT kernel.
export const BEND_VERSIONS = ['2.0.41'] as const
export type BendVersion = (typeof BEND_VERSIONS)[number]

const BEND_PLATFORMS = ['linux-x64', 'linux-arm64'] as const
type BendPlatform = (typeof BEND_PLATFORMS)[number]

export type ReleaseArchive = {
	readonly archive: string
	readonly sha256: string
}

type BendToolchain = {
	readonly bend: ReleaseArchive
	readonly lean: ReleaseArchive
}

const LEAN_RELEASE =
	'https://github.com/leanprover/lean4/releases/download/v4.34.0'
const BEND_RELEASES: Record<
	BendVersion,
	Record<BendPlatform, BendToolchain>
> = {
	'2.0.41': {
		'linux-x64': {
			bend: {
				archive:
					'https://github.com/bendlang/bend/releases/download/v2.0.41/bend-2.0.41-linux-x64.tar.gz',
				sha256: 'dd76436bd4f9fca944ca3a9afe5c4bfeb1d0049ec82186f174da470ffb73e25b',
			},
			lean: {
				archive: `${LEAN_RELEASE}/lean-4.34.0-linux.tar.zst`,
				sha256: 'caaa98356098c85dc0fcbbd28e1ec66f39eb6551829972b752ff20e1286b646b',
			},
		},
		'linux-arm64': {
			bend: {
				archive:
					'https://github.com/bendlang/bend/releases/download/v2.0.41/bend-2.0.41-linux-arm64.tar.gz',
				sha256: '1e4b6a30b60b5f0186d69230a3d1ffacf7fb01d00e40573880a0c44e6074ee00',
			},
			lean: {
				archive: `${LEAN_RELEASE}/lean-4.34.0-linux_aarch64.tar.zst`,
				sha256: '40b04fdb7fb849d3c80e10c3bbeebc7b7354b6d3f07450b9168c2149b40d2a82',
			},
		},
	},
}

// The release tarball unpacks a bend/ tree keeping bin/bend beside bend2/ runtime files.
export const BEND_BIN_SEGMENTS = ['bend', 'bin'] as const

function isBendPlatform(platform: string): platform is BendPlatform {
	return BEND_PLATFORMS.some(supported => supported === platform)
}

export function bendToolchain(
	version: BendVersion,
	platform: string,
): BendToolchain {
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

export function unpackLean(archive: string, directory: string): Command {
	return {
		program: 'tar',
		args: [
			'--extract',
			'--zstd',
			'--strip-components=1',
			'--file',
			archive,
			'--directory',
			directory,
		],
	}
}
