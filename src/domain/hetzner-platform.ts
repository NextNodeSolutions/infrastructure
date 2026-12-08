export const TAILSCALE_SERVER_TAG = 'tag:server'
export const TAILSCALE_VERSION = '1.106.4'
export const TAILSCALE_ARCHIVE_SHA256 =
	'b2ed0c7b6109669d690ceef57e9112a0fc24f45c5cafacdc2ae999a91d1050f1'
export const CADDY_IMAGE =
	'caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
export const VPS_IMAGE = '161547269' // Ubuntu 24.04 x86
export const VPS_PROGRAM = 'src/adapters/hetzner-host.py'
export const VPS_SSH_COMMAND = 'sudo -n /usr/local/sbin/nextnode-release'

export const CRANE = {
	url: 'https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz',
	sha256: '0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0',
} as const

export const HETZNER_PROVIDER = {
	name: 'hcloud',
	version: '1.43.4',
	sha256: '9829154fda21be19259b3c5f05896e6e64f5b672a70a002ca323933ad2e7c47c',
} as const
const CLOUDFLARE_PROVIDER = {
	name: 'cloudflare',
	version: '6.24.0',
	sha256: '1b59527bfa35d0990d2fe6fa61adb1d32d671374672b7d0821c90e7ff6f1c25a',
} as const
export const RANDOM_PROVIDER = {
	name: 'random',
	version: '4.21.6',
	sha256: 'd23098a615cd8590e026ec3d36c95f00617d93b0af14164162b81cf1af808174',
} as const
const TLS_PROVIDER = {
	name: 'tls',
	version: '5.6.3',
	sha256: '0992fed36ad12323f1acb37ece0fb5eb7419821a96df823c1b5fa0be5d42bd44',
} as const
export const APP_PROVIDERS = [
	CLOUDFLARE_PROVIDER,
	RANDOM_PROVIDER,
	TLS_PROVIDER,
] as const

export const R2_OBJECT_PERMISSIONS = [
	'6a018a9f2fc74eb6b293b0c548f38b39',
	'2efd5506f9c8494dacb1fa10a3e7d5b6',
] as const
