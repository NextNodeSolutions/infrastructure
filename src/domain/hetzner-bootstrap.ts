import {
	CADDY_IMAGE,
	TAILSCALE_ARCHIVE_SHA256,
	TAILSCALE_VERSION,
} from './hetzner-platform.ts'

const BASE = '/var/lib/nextnode'
const UBUNTU_SNAPSHOT = '20261207T000000Z'
const SNAPSHOT_SOURCES = '/etc/apt/nextnode-ubuntu.sources'
const UBUNTU_SOURCES = `Types: deb
URIs: http://archive.ubuntu.com/ubuntu
Suites: noble noble-updates noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`
const ARCHIVE = `tailscale_${TAILSCALE_VERSION}_amd64`
const DAEMON = `[Unit]
Description=Tailscale node agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/tailscaled --state=/var/lib/tailscale/tailscaled.state
Restart=on-failure
StateDirectory=tailscale
RuntimeDirectory=tailscale

[Install]
WantedBy=multi-user.target
`

// An application holds up to three networks during a release, and Docker's default pools
// run out near thirty networks on a shared host.
const DOCKER_DAEMON = `${JSON.stringify({
	'default-address-pools': [{ base: '10.200.0.0/16', size: 24 }],
})}\n`

const HOST_FIREWALL = `#!/bin/sh
set -eu
iptables -I INPUT -i br-+ -m conntrack --ctstate NEW -j DROP
iptables -I DOCKER-USER -i br-+ -d 169.254.0.0/16 -j DROP
iptables -I DOCKER-USER -i br-+ -o tailscale0 -j DROP
ip6tables -I INPUT -i br-+ -m conntrack --ctstate NEW -j DROP
ip6tables -I FORWARD -i br-+ -o tailscale0 -j DROP
`

const FIREWALL_SERVICE = `[Unit]
Description=Block application container access to the host and tailnet
Requires=docker.service
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nextnode-firewall
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`

const BACKUP_SERVICE = `[Unit]
Description=Back up NextNode PostgreSQL applications
Requires=docker.service
After=docker.service
ConditionPathExists=${BASE}/ready

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nextnode-release backup
TimeoutStartSec=infinity
`

const BACKUP_TIMER = `[Unit]
Description=Run the daily NextNode PostgreSQL backups

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
`

const INITIAL_CADDYFILE =
	'{\n\tadmin unix//run/nextnode/admin.sock\n}\n\nimport /etc/caddy/*.conf\n'

function initialize(hostname: string): string {
	return `#!/bin/sh
set -eu
umask 077
snapshot_apt() {
  apt-get -o Dir::Etc::sourcelist=${SNAPSHOT_SOURCES} -o Dir::Etc::sourceparts=- -o Acquire::Retries=3 -o DPkg::Lock::Timeout=120 --snapshot '${UBUNTU_SNAPSHOT}' "$@"
}
snapshot_apt -o APT::Update::Error-Mode=any update
DEBIAN_FRONTEND=noninteractive snapshot_apt install --yes docker.io docker-compose-v2 curl
install -d -m 0700 ${BASE}/caddy/config ${BASE}/caddy/run ${BASE}/apps
install -m 0600 /root/nextnode-caddyfile ${BASE}/caddy/config/Caddyfile
curl --fail --silent --show-error --location --max-time 120 https://pkgs.tailscale.com/stable/${ARCHIVE}.tgz -o /root/tailscale.tgz
printf '%s  %s\\n' '${TAILSCALE_ARCHIVE_SHA256}' '/root/tailscale.tgz' | sha256sum --check --status
for binary in tailscale tailscaled; do
  tar -xzf /root/tailscale.tgz -C /usr/local/bin --strip-components=1 "${ARCHIVE}/$binary"
done
systemctl daemon-reload
systemctl enable --now docker nextnode-firewall tailscaled
/usr/local/bin/tailscale up --hostname=${hostname} --ssh --accept-dns=false --auth-key=file:/root/nextnode-join
rm /root/nextnode-join
/usr/bin/docker network create nextnode-proxy
/usr/bin/docker run --detach --restart unless-stopped --name nextnode-caddy --network nextnode-proxy --publish 0.0.0.0:80:80 --publish 0.0.0.0:443:443 --mount type=bind,src=${BASE}/caddy/config,dst=/etc/caddy,readonly --mount type=bind,src=${BASE}/caddy/run,dst=/run/nextnode --volume nextnode-caddy-data:/data '${CADDY_IMAGE}'
systemctl enable --now nextnode-backup.timer
touch ${BASE}/ready
`
}

function file(
	path: string,
	permissions: string,
	content: string,
): {
	readonly path: string
	readonly permissions: string
	readonly content: string
} {
	return { path, permissions, content }
}

export function cloudInit(
	hostname: string,
	key: string,
	challenge: string,
	hostProgram: string,
): string {
	const files = [
		file('/root/nextnode-join', '0600', key),
		file('/root/nextnode-caddyfile', '0600', INITIAL_CADDYFILE),
		file(SNAPSHOT_SOURCES, '0644', UBUNTU_SOURCES),
		file('/etc/docker/daemon.json', '0644', DOCKER_DAEMON),
		file('/usr/local/sbin/nextnode-release', '0700', hostProgram),
		file('/usr/local/sbin/nextnode-init', '0700', initialize(hostname)),
		file('/usr/local/sbin/nextnode-firewall', '0700', HOST_FIREWALL),
		file('/etc/systemd/system/tailscaled.service', '0644', DAEMON),
		file(
			'/etc/systemd/system/nextnode-backup.service',
			'0644',
			BACKUP_SERVICE,
		),
		file('/etc/systemd/system/nextnode-backup.timer', '0644', BACKUP_TIMER),
		file(
			'/etc/systemd/system/nextnode-firewall.service',
			'0644',
			FIREWALL_SERVICE,
		),
		file(
			'/etc/sudoers.d/nextnode-release',
			'0440',
			'deploy ALL=(root) NOPASSWD: /usr/local/sbin/nextnode-release ""\n',
		),
		file('/etc/nextnode-challenge', '0600', challenge),
	]
	return `#cloud-config\n${JSON.stringify({
		ssh_pwauth: false,
		disable_root: true,
		users: [{ name: 'deploy', shell: '/bin/bash', lock_passwd: true }],
		write_files: files,
		runcmd: [['/usr/local/sbin/nextnode-init']],
	})}\n`
}
