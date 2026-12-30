import { describe, expect, it } from 'vitest'

import {
	cargoDependencyDirectories,
	cargoMetadataCommand,
	rustWorkerInputPaths,
} from '../../src/domain/cargo-graph.ts'
import { Refusal } from '../../src/domain/refusal.ts'
import {
	addWasmTargetCommand,
	decodeRustWorkerCrate,
	installWorkerBuildCommand,
	runWorkerBuildCommand,
	unpackWorkerBuildCommand,
	WASM_TARGET,
	workerBuildReleaseFor,
	workerVersionFromLock,
} from '../../src/domain/worker-build.ts'

describe('Rust Worker crate detection', () => {
	it('recognises a cdylib package depending on the worker crate', () => {
		expect(
			decodeRustWorkerCrate({
				package: { name: 'radis-worker' },
				lib: { 'crate-type': ['cdylib'] },
				dependencies: { worker: '0.9' },
			}),
		).toEqual({ packageName: 'radis-worker' })
	})

	it('recognises crate_type underscore alias, renamed worker dep, and target-gated worker dep', () => {
		expect(
			decodeRustWorkerCrate({
				package: { name: 'renamed-worker' },
				lib: { crate_type: ['cdylib', 'rlib'] },
				dependencies: {
					cf_worker: { package: 'worker', version: '0.10' },
				},
			}),
		).toEqual({ packageName: 'renamed-worker' })

		expect(
			decodeRustWorkerCrate({
				package: { name: 'wasm-only-worker' },
				lib: { 'crate-type': ['cdylib'] },
				target: {
					'cfg(target_arch = "wasm32")': {
						dependencies: { worker: { version: '0.9' } },
					},
				},
			}),
		).toEqual({ packageName: 'wasm-only-worker' })
	})

	it('considers inherited dependency aliases and checks explicit renames', () => {
		const crate = {
			package: { name: 'edge-worker' },
			lib: { 'crate-type': ['cdylib'] },
		}
		expect(
			decodeRustWorkerCrate({
				...crate,
				dependencies: { edge_sdk: { workspace: true } },
			}),
		).toEqual({ packageName: 'edge-worker' })
		expect(
			decodeRustWorkerCrate({
				...crate,
				dependencies: { worker: { package: 'other', version: '1' } },
			}),
		).toBeUndefined()
	})

	it('ignores workspace manifests, non-cdylib crates, and crates without worker', () => {
		expect(
			decodeRustWorkerCrate({ workspace: { members: ['crates/*'] } }),
		).toBeUndefined()
		expect(
			decodeRustWorkerCrate({
				package: { name: 'radis-ffi' },
				lib: { 'crate-type': ['cdylib'] },
				dependencies: { serde: '1' },
			}),
		).toBeUndefined()
		expect(
			decodeRustWorkerCrate({
				package: { name: 'radis-storage' },
				lib: { 'crate-type': ['rlib'] },
				dependencies: { worker: '0.9' },
			}),
		).toBeUndefined()
	})
})

describe('Cargo.lock worker version resolution', () => {
	it('resolves a single locked worker package', () => {
		const version = workerVersionFromLock(
			{
				package: [
					{
						name: 'radis-worker',
						version: '0.1.0',
						dependencies: ['worker', 'serde'],
					},
					{
						name: 'worker',
						version: '0.9.0',
						source: 'registry+https://github.com/rust-lang/crates.io-index',
					},
				],
			},
			'radis-worker',
			'Cargo.lock',
		)
		expect(version).toBe('0.9.0')
	})

	it('uses the crate-pinned version when Cargo.lock holds multiple worker versions', () => {
		const version = workerVersionFromLock(
			{
				package: [
					{
						name: 'radis-worker',
						version: '0.1.0',
						dependencies: [
							'worker 0.10.2 (registry+https://github.com/rust-lang/crates.io-index)',
						],
					},
					{ name: 'worker', version: '0.9.0' },
					{ name: 'worker', version: '0.10.2' },
				],
			},
			'radis-worker',
			'Cargo.lock',
		)
		expect(version).toBe('0.10.2')
	})

	it('refuses when worker is missing or ambiguous in Cargo.lock', () => {
		expect(() =>
			workerVersionFromLock(
				{ package: [{ name: 'radis-worker', version: '0.1.0' }] },
				'radis-worker',
				'Cargo.lock',
			),
		).toThrow(Refusal)

		expect(() =>
			workerVersionFromLock(
				{
					package: [
						{
							name: 'radis-worker',
							version: '0.1.0',
							dependencies: ['worker'],
						},
						{ name: 'worker', version: '0.9.0' },
						{ name: 'worker', version: '0.10.0' },
					],
				},
				'radis-worker',
				'Cargo.lock',
			),
		).toThrow(Refusal)
	})
})

describe('pinned worker-build release selection', () => {
	it('maps supported worker crate lines to SHA-256 pinned crates.io archives', () => {
		const release09 = workerBuildReleaseFor('0.9.0', 'Cargo.lock')
		expect(release09.version).toBe('0.9.0')
		expect(release09.sha256).toMatch(/^[a-f0-9]{64}$/)
		expect(release09.archive).toContain('worker-build-0.9.0.crate')

		const release010 = workerBuildReleaseFor('0.10.4', 'Cargo.lock')
		expect(release010.version).toBe('0.10.0')
		expect(release010.sha256).toMatch(/^[a-f0-9]{64}$/)
		expect(release010.archive).toContain('worker-build-0.10.0.crate')
	})

	it('refuses unsupported or prerelease worker versions with a Cargo.lock Refusal', () => {
		expect(() => workerBuildReleaseFor('0.8.0', 'Cargo.lock')).toThrow(
			Refusal,
		)
		expect(() =>
			workerBuildReleaseFor('0.9.0-beta.1', 'Cargo.lock'),
		).toThrow(Refusal)
	})
})

describe('Cargo dependency graph and input paths', () => {
	it('collects transitive non-dev path dependencies of the target crate', () => {
		const graph = cargoDependencyDirectories(
			{
				workspace_root: '/repo',
				packages: [
					{
						manifest_path: '/repo/crates/radis-worker/Cargo.toml',
						dependencies: [
							{
								name: 'radis-engine',
								kind: null,
								path: '/repo/crates/radis-engine',
							},
							{
								name: 'test-helper',
								kind: 'dev',
								path: '/repo/crates/test-helper',
							},
							{ name: 'worker', kind: null, path: null },
							{
								name: 'excluded-bridge',
								kind: null,
								path: '/repo/excluded-bridge',
							},
						],
					},
					{
						manifest_path: '/repo/crates/radis-engine/Cargo.toml',
						dependencies: [
							{
								name: 'radis-domain',
								kind: null,
								path: '/repo/crates/radis-domain',
							},
							{
								name: 'build-macros',
								kind: 'build',
								path: '/repo/crates/build-macros',
							},
						],
					},
					{
						manifest_path: '/repo/crates/radis-domain/Cargo.toml',
						dependencies: [],
					},
					{
						manifest_path: '/repo/crates/build-macros/Cargo.toml',
						dependencies: [],
					},
					{
						manifest_path: '/repo/crates/radis-cli/Cargo.toml',
						dependencies: [
							{
								name: 'radis-engine',
								kind: null,
								path: '/repo/crates/radis-engine',
							},
						],
					},
				],
			},
			'/repo/crates/radis-worker/Cargo.toml',
		)
		expect(graph).toEqual({
			workspaceRoot: '/repo',
			hasWorkerDependency: true,
			unlistedDirectories: ['/repo/excluded-bridge'],
			directories: [
				'/repo/crates/radis-worker',
				'/repo/crates/radis-engine',
				'/repo/excluded-bridge',
				'/repo/crates/radis-domain',
				'/repo/crates/build-macros',
			],
		})
	})

	it('builds git diff input paths for root and nested Cargo workspaces', () => {
		expect(
			rustWorkerInputPaths('.', 'crates/radis-worker', [
				'crates/radis-worker',
				'crates/radis-domain',
			]),
		).toEqual([
			'crates/radis-worker',
			'crates/radis-domain',
			'Cargo.toml',
			'Cargo.lock',
			'rust-toolchain',
			'rust-toolchain.toml',
			'.cargo/config',
			'.cargo/config.toml',
			'crates/rust-toolchain',
			'crates/rust-toolchain.toml',
			'crates/.cargo/config',
			'crates/.cargo/config.toml',
		])

		const nested = rustWorkerInputPaths('backend', 'backend/worker', [
			'backend/worker',
		])
		expect(nested).toContain('backend/Cargo.lock')
		expect(nested).toContain('rust-toolchain.toml')
	})
})

describe('Rust Worker commands', () => {
	it('constructs shell-free argument arrays for cargo, rustup, tar, and worker-build', () => {
		expect(cargoMetadataCommand('/repo/Cargo.toml')).toEqual({
			program: 'cargo',
			args: [
				'metadata',
				'--format-version',
				'1',
				'--no-deps',
				'--offline',
				'--manifest-path',
				'/repo/Cargo.toml',
			],
		})
		expect(addWasmTargetCommand()).toEqual({
			program: 'rustup',
			args: ['target', 'add', WASM_TARGET],
		})
		expect(unpackWorkerBuildCommand('/tmp/a.crate', '/tmp/src')).toEqual({
			program: 'tar',
			args: [
				'--extract',
				'--gzip',
				'--strip-components=1',
				'--file',
				'/tmp/a.crate',
				'--directory',
				'/tmp/src',
			],
		})
		expect(installWorkerBuildCommand('/tmp/src', '/tmp/root')).toEqual({
			program: 'cargo',
			args: [
				'install',
				'--path',
				'/tmp/src',
				'--locked',
				'--root',
				'/tmp/root',
			],
		})
		expect(runWorkerBuildCommand('/tmp/root/bin/worker-build')).toEqual({
			program: '/tmp/root/bin/worker-build',
			args: ['--release', '--', '--locked'],
		})
	})
})
