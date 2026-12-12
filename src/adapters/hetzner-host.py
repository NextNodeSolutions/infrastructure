#!/usr/bin/python3
"""Apply one platform-generated application release on an assigned VPS."""

import fcntl
import hashlib
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from pathlib import Path, PurePosixPath
from uuid import uuid4

ROOT = Path('/var/lib/nextnode')
CADDY = ROOT / 'caddy' / 'config'
DOCKER = '/usr/bin/docker'
SLOTS = ('blue', 'green')
PROJECT = re.compile(r'app-[0-9]+-[a-z0-9-]+\Z')
REVISION = re.compile(r'[a-f0-9]{40}\Z')
DIGEST = re.compile(r'sha256:[a-f0-9]{64}\Z')
IMAGE = re.compile(r'nextnode/app-[0-9]+-[a-z0-9-]+-[a-z0-9-]+:sha-[a-f0-9]{64}\Z')
REGISTRY_IMAGE = re.compile(r'ghcr\.io/[a-z0-9_./-]+:i-was-a-digest\Z')
POSTGRES_IMAGE = 'postgres:18.4-bookworm@sha256:882236b897e39051d2368c5ccc6cda944904723506b2dfc97f2a8f5bc9afa382'
POSTGRES_VOLUME = '/var/lib/postgresql'
POSTGRES_START_SECONDS = 90
POSTGRES_RESTORE_SECONDS = 900
POSTGRES_HEALTH_INTERVAL = 2
HOST_TRUST_BUNDLE = '/etc/ssl/certs/ca-certificates.crt'
WALG_URL = 'https://github.com/wal-g/wal-g/releases/download/v3.0.10/wal-g-pg-22.04-amd64'
WALG_DIGEST = 'ef16ca5fc079feab65c79cfdb75d80ce0d84622a3ab25b1fd2c8a3b9f1e0d9e5'
CLUSTER_ID = re.compile(r'[1-9][0-9]{0,19}\Z')
CLUSTER_COMMAND = '''LC_ALL=C pg_controldata "$PGDATA" | awk '/^Database system identifier:/ { print $NF }' '''
WALG_WRAPPER = f'''#!/bin/sh
set -eu
cluster=${{NEXTNODE_BACKUP_CLUSTER:-}}
if [ -z "$cluster" ]; then
    cluster=$({CLUSTER_COMMAND})
fi
case "$cluster" in
    ''|*[!0-9]*) echo 'Missing PostgreSQL backup cluster identifier' >&2; exit 1 ;;
esac
export WALG_S3_PREFIX="${{WALG_S3_PREFIX}}/$cluster"
exec /usr/local/bin/wal-g-bin "$@"
'''
POSTGRES_INIT = '''#!/bin/sh
set -eu
psql --set ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\\getenv app_password NEXTNODE_DATABASE_PASSWORD
CREATE ROLE nextnode LOGIN PASSWORD :'app_password';
ALTER DATABASE nextnode OWNER TO nextnode;
SQL
'''


def run(*command, input_file=None, timeout=300):
    result = subprocess.run(command, stdin=input_file, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'{" ".join(command[:3])} failed (exit {result.returncode})')
    return result.stdout.decode().strip()


def write(path, content):
    temporary = path.with_suffix(path.suffix + '.new')
    temporary.write_text(content, encoding='utf-8')
    os.replace(temporary, path)


def record(path):
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding='utf-8'))


def compose(path, *command, timeout=300):
    return run(DOCKER, 'compose', '--env-file', '/dev/null',
               '--file', str(path / 'compose.json'), *command, timeout=timeout)


def verify_image_archive(archive, digest, source):
    with tarfile.open(fileobj=archive) as image:
        members = image.getmembers()
        paths = {PurePosixPath(member.name) for member in members}
        if len(paths) != len(members) or any(path.is_absolute() or '..' in path.parts for path in paths):
            raise RuntimeError('image archive contains invalid or duplicate paths')
        if any(not (member.isfile() or member.isdir()) for member in members):
            raise RuntimeError('image archive contains an entry other than a file or directory')
        manifest = image.extractfile('manifest.json')
        if manifest is None:
            raise RuntimeError('image archive is missing its manifest')
        with manifest:
            entries = json.load(manifest)
        if len(entries) != 1 or entries[0]['RepoTags'] != [source]:
            raise RuntimeError('image archive differs from the verified registry reference')
        member = image.getmember(entries[0]['Config'])
        if not member.isfile():
            raise RuntimeError('image configuration must be a file')
        config = image.extractfile(member)
        if config is None:
            raise RuntimeError('image archive is missing its configuration')
        with config:
            actual = f"sha256:{hashlib.file_digest(config, 'sha256').hexdigest()}"
        if actual != digest:
            raise RuntimeError('image configuration differs from the verified registry manifest')


def load_image(request):
    digest = request['configDigest']
    source = request['sourceReference']
    image = request['localReference']
    if not DIGEST.fullmatch(digest) or not IMAGE.fullmatch(image) or not REGISTRY_IMAGE.fullmatch(source):
        raise RuntimeError('invalid platform image ID or reference')
    with tempfile.TemporaryFile(dir=ROOT) as archive:
        shutil.copyfileobj(sys.stdin.buffer, archive)
        archive.seek(0)
        verify_image_archive(archive, digest, source)
        archive.seek(0)
        run(DOCKER, 'image', 'load', '--quiet', input_file=archive)
    run(DOCKER, 'image', 'tag', source, image)


def slot_path(path, slot):
    return path / 'slots' / slot


def slot_project(path, slot):
    return f'slot-{slot}-{path.name}'


def slot_network(path, slot):
    return f'{slot_project(path, slot)}_default'


def slot_of(state):
    slot = state.get('slot') if state else None
    if slot is not None and slot not in SLOTS:
        raise RuntimeError(f'invalid release slot: {slot}')
    return slot


def next_slot(previous):
    return SLOTS[1] if slot_of(previous) == SLOTS[0] else SLOTS[0]


def service_alias(path, service, slot=None):
    name = f'{path.name}/{slot}/{service}' if slot else f'{path.name}/{service}'
    return 'service-' + hashlib.sha256(name.encode()).hexdigest()[:32]


def environment_of(environment):
    return {name: value.replace('$', '$$') for name, value in environment.items()}


def compose_service(service, alias):
    return {
        'image': service['image'],
        'pull_policy': 'never',
        'restart': 'unless-stopped',
        'cap_drop': ['ALL'],
        'security_opt': ['no-new-privileges:true'],
        'networks': {'default': {'aliases': [alias]}},
        'environment': environment_of(service['environment']),
    }


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP = urllib.request.build_opener(NoRedirect())


def check_health(url, seconds, revision=None):
    return wait_for_health(lambda: url, url, seconds, revision)


def wait_for_health(url_for, label, seconds, revision=None):
    deadline = time.monotonic() + seconds
    last = 'no response'
    while True:
        try:
            url = url_for()
            address = f'{url}{"&" if "?" in url else "?"}nextnode_check={uuid4().hex}'
            request = urllib.request.Request(address, headers={
                'Cache-Control': 'no-cache', 'User-Agent': 'NextNode-Health/1.0',
            })
            with HTTP.open(request, timeout=5) as response:
                if revision is None or response.headers.get('X-NextNode-Revision') == revision:
                    return response.status
                last = 'unexpected serving revision'
        except urllib.error.HTTPError as error:
            last = f'HTTP {error.code}'
        except (urllib.error.URLError, TimeoutError, ServiceStarting) as error:
            last = str(error)
        if time.monotonic() >= deadline:
            raise RuntimeError(f'health check for {label} failed: {last}')
        time.sleep(2)


def caddy(*command):
    return run(DOCKER, 'exec', 'nextnode-caddy', 'caddy', *command)


def reload_caddy():
    caddy('validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
    caddy('reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile',
          '--address', 'unix//run/nextnode/admin.sock')


def container_networks(container):
    return json.loads(run(DOCKER, 'container', 'inspect', '--format',
                          '{{json .NetworkSettings.Networks}}', container))


def connect_network(container, network, alias=None):
    networks = container_networks(container)
    if network in networks:
        aliases = networks[network].get('Aliases') or []
        if alias is None or alias in aliases:
            return
        run(DOCKER, 'network', 'disconnect', network, container)
    extra = ['--alias', alias] if alias else []
    run(DOCKER, 'network', 'connect', *extra, network, container)


def disconnect_network(container, network):
    if network in container_networks(container):
        run(DOCKER, 'network', 'disconnect', network, container)


def postgres_container(path):
    configuration = record(path / 'compose.json')
    if not configuration or 'postgres' not in configuration['services']:
        return None
    container = compose(path, 'ps', '--quiet', 'postgres')
    return container or None


def attach_postgres(path, network):
    container = postgres_container(path)
    if not container:
        raise RuntimeError('PostgreSQL container is not running')
    connect_network(container, network, alias='postgres')


class ServiceStarting(Exception):
    pass


def service_url(path, network, service):
    name = service['name']
    container = compose(path, 'ps', '--quiet', name)
    if not container:
        raise ServiceStarting(f'{name} has no running container')
    template = '{{(index .NetworkSettings.Networks "' + network + '").IPAddress}}'
    address = run(DOCKER, 'container', 'inspect', '--format', template, container)
    if not address:
        raise ServiceStarting(f'{name} has no container address yet')
    try:
        ip = ipaddress.IPv4Address(address)
    except ValueError as failure:
        # Docker 29+ formats an unassigned netip.Addr as "invalid IP" while starting.
        raise ServiceStarting(f'{name} has no valid IPv4 address yet ({address})') from failure
    return f"http://{ip}:{service['port']}{service['healthPath']}"


def route_lines(path, revision, route, upstream):
    hostname = route['hostname']
    lines = [f'{hostname} {{']
    if material := route.get('certificate'):
        base = f'{path.name}-{revision}-{hostname}'
        write(CADDY / f'{base}.crt', material['certificate'])
        write(CADDY / f'{base}.key', material['privateKey'])
        lines.append(f'  tls /etc/caddy/{base}.crt /etc/caddy/{base}.key')
    lines.extend([f'  header X-NextNode-Revision {revision}',
                  f'  reverse_proxy {upstream}', '}'])
    return lines


def sha256_of(path):
    with path.open('rb') as content:
        return hashlib.file_digest(content, 'sha256').hexdigest()


def wal_g_binary():
    binary = ROOT / f'wal-g-{WALG_DIGEST}'
    if binary.exists():
        if sha256_of(binary) != WALG_DIGEST:
            raise RuntimeError('installed WAL-G checksum differs from the release program')
        return binary
    with tempfile.TemporaryDirectory(dir=ROOT) as directory:
        download = Path(directory) / 'wal-g'
        with urllib.request.urlopen(WALG_URL, timeout=30) as response, download.open('wb') as output:
            shutil.copyfileobj(response, output)
        if sha256_of(download) != WALG_DIGEST:
            raise RuntimeError('downloaded WAL-G checksum differs from the release program')
        download.chmod(0o755)
        os.replace(download, binary)
    return binary


def postgres_health(command, seconds):
    return {
        'test': command,
        'interval': f'{POSTGRES_HEALTH_INTERVAL}s',
        'timeout': '5s',
        'retries': seconds // POSTGRES_HEALTH_INTERVAL,
    }


def postgres_service(path, database):
    setup = path / 'postgres-init.sh'
    write(setup, POSTGRES_INIT)
    setup.chmod(0o755)
    service = {
        'image': POSTGRES_IMAGE,
        'restart': 'unless-stopped',
        'security_opt': ['no-new-privileges:true'],
        'labels': {'nextnode.postgres-init': sha256_of(setup)},
        'environment': environment_of(database['environment']),
        'healthcheck': postgres_health(
            ['CMD', 'pg_isready', '--host', '127.0.0.1', '--username', 'postgres', '--dbname', 'nextnode'],
            POSTGRES_START_SECONDS,
        ),
        'volumes': [
            f'postgres:{POSTGRES_VOLUME}',
            f'{setup}:/docker-entrypoint-initdb.d/nextnode.sh:ro',
        ],
    }
    if database['backups']:
        binary = wal_g_binary()
        wrapper = path / 'wal-g'
        write(wrapper, WALG_WRAPPER)
        wrapper.chmod(0o755)
        service['labels']['nextnode.wal-g-wrapper'] = sha256_of(wrapper)
        service['environment']['WALG_PREVENT_WAL_OVERWRITE'] = 'true'
        service['volumes'].extend([
            f'{binary}:/usr/local/bin/wal-g-bin:ro',
            f'{wrapper}:/usr/local/bin/wal-g:ro',
            f'{HOST_TRUST_BUNDLE}:{HOST_TRUST_BUNDLE}:ro',
        ])
        service['command'] = [
            'postgres', '-c', 'archive_mode=on', '-c', 'archive_timeout=60',
            '-c', 'archive_command=wal-g wal-push %p',
        ]
    return service


def start_postgres(path, seconds=POSTGRES_START_SECONDS):
    compose(path, 'up', '--wait', '--wait-timeout', str(seconds), '--no-deps', 'postgres',
            timeout=seconds + 120)


def active_backup_config(path):
    active = record(path / 'active.json')
    database = active.get('postgres') if active else None
    if database and database['backups']:
        return database
    return None


@contextmanager
def release_lock(path, flags=fcntl.LOCK_EX):
    with path.open('a', encoding='utf-8') as lock:
        try:
            fcntl.flock(lock, flags)
        except BlockingIOError as error:
            raise RuntimeError(f'{path.parent.name} already has a release or PostgreSQL backup in progress') from error
        yield


def postgres_cluster(path):
    cluster = compose(path, 'exec', '-T', '--user', 'postgres', 'postgres', 'sh', '-ec', CLUSTER_COMMAND)
    if not CLUSTER_ID.fullmatch(cluster):
        raise RuntimeError(f'{path.name} did not return a PostgreSQL system identifier')
    return cluster


def backup_postgres(path):
    if not active_backup_config(path):
        return
    if (path / 'pending.json').exists():
        raise RuntimeError(f'{path.name} has an unfinished release')
    command = ('exec', '-T', '--user', 'postgres', 'postgres', 'timeout', '--kill-after=10s', '14m', 'sh', '-ec')
    compose(path, *command, 'exec wal-g backup-push "$PGDATA" --wait-for-archive', timeout=900)
    compose(path, *command, '''
        dump=$(mktemp)
        trap 'rm -f -- "$dump"' EXIT
        pg_dump --format=custom --dbname=nextnode --file="$dump"
        wal-g st put "$dump" "dumps/$(date -u +%Y%m%dT%H%M%SZ).dump"
    ''', timeout=900)
    print(f'{path.name}: uploaded physical and logical backups for cluster {postgres_cluster(path)}', flush=True)


def backup_applications():
    failures = []
    for path in sorted((ROOT / 'apps').iterdir()):
        if not PROJECT.fullmatch(path.name):
            continue
        try:
            with release_lock(path / 'postgres.lock'):
                backup_postgres(path)
        except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as error:
            failures.append(f'{path.name}: {error}')
    if failures:
        raise RuntimeError('; '.join(failures))


def restore_backup(project, cluster=None):
    if not PROJECT.fullmatch(project):
        raise RuntimeError('invalid application for PostgreSQL restore')
    source = ROOT / 'apps' / project
    database = active_backup_config(source)
    if not database:
        raise RuntimeError(f'{project} has no active PostgreSQL backup configuration')
    cluster = cluster or postgres_cluster(source)
    if not CLUSTER_ID.fullmatch(cluster):
        raise RuntimeError('invalid PostgreSQL system identifier')
    path = ROOT / f'restore-{uuid4().hex}'
    path.mkdir()
    service = postgres_service(path, database)
    service['environment']['NEXTNODE_BACKUP_CLUSTER'] = cluster
    service['command'] = ['postgres', '-c', 'archive_mode=off']
    service['restart'] = 'no'
    service['healthcheck'] = postgres_health(
        ['CMD-SHELL', 'psql -XAt -U postgres -d nextnode -c "SELECT pg_is_in_recovery()" | grep -Fxq f'],
        POSTGRES_RESTORE_SECONDS,
    )
    write(path / 'compose.json', json.dumps({
        'name': path.name, 'services': {'postgres': service}, 'volumes': {'postgres': {}},
    }))
    print(f'Restoring PostgreSQL into isolated project {path.name}', flush=True)
    compose(path, 'run', '--rm', '--no-deps', '--entrypoint', '/bin/sh', 'postgres', '-ec', '''
        install -d -o postgres -g postgres -m 0700 "$PGDATA"
        gosu postgres wal-g backup-fetch "$PGDATA" LATEST
        printf "\\nrestore_command = 'wal-g wal-fetch %%f %%p'\\n" >> "$PGDATA/postgresql.auto.conf"
        touch "$PGDATA/recovery.signal"
    ''', timeout=900)
    start_postgres(path, POSTGRES_RESTORE_SECONDS)
    replay_lsn = compose(path, 'exec', '-T', '--user', 'postgres', 'postgres',
                         'psql', '-XAt', '--dbname=nextnode', '--command=SELECT pg_last_wal_replay_lsn()')
    print(f'{path.name}: WAL replay finished at {replay_lsn} on its private Compose network')


def ensure_postgres(path, database, previous):
    configuration = {
        'name': path.name,
        'services': {'postgres': postgres_service(path, database)},
        'volumes': {'postgres': {}},
    }
    write(path / 'compose.json', json.dumps(configuration))
    start_postgres(path)
    previous_slot = slot_of(previous)
    if previous_slot and previous.get('postgres'):
        attach_postgres(path, slot_network(path, previous_slot))


def start_services(directory, project, network, services):
    for service in services:
        name = service['name']
        compose(directory, 'up', '--detach', '--no-deps', name)
        wait_for_health(
            lambda s=service: service_url(directory, network, s),
            f'{project}/{name}',
            60,
        )


def stage_slot(path, slot, request):
    target = slot_path(path, slot)
    target.mkdir(parents=True, exist_ok=True)
    project = slot_project(path, slot)
    network = slot_network(path, slot)
    services = request['services']
    configuration = {
        'name': project,
        'services': {
            service['name']: compose_service(
                service, service_alias(path, service['name'], slot))
            for service in services
        },
    }
    write(target / 'compose.json', json.dumps(configuration))
    compose(target, 'up', '--no-start', '--remove-orphans')
    if request.get('postgres'):
        attach_postgres(path, network)
    start_services(target, project, network, services)


def ensure_legacy(path, request):
    services = request['services']
    configuration = {'name': path.name, 'services': {
        service['name']: compose_service(service, service_alias(path, service['name']))
        for service in services
    }}
    database = request.get('postgres')
    if database:
        configuration['services']['postgres'] = postgres_service(path, database)
        configuration['volumes'] = {'postgres': {}}
    write(path / 'compose.json', json.dumps(configuration))
    if database:
        start_postgres(path)
    start_services(path, path.name, f'{path.name}_default', services)


def switch_caddy(path, request, slot):
    network = slot_network(path, slot) if slot else f'{path.name}_default'
    connect_network('nextnode-caddy', network)
    revision = request['revision']
    lines = []
    routes = []
    for service in request['services']:
        if route := service.get('route'):
            upstream = f"{service_alias(path, service['name'], slot)}:{service['port']}"
            lines.extend(route_lines(path, revision, route, upstream))
            routes.append((route['hostname'], service['healthPath']))
    write(CADDY / f'{path.name}.conf', '\n'.join(lines))
    reload_caddy()
    return routes


def verify_public_routes(routes, revision, first=False):
    status = 200
    for hostname, health_path in routes:
        status = check_health(
            f'https://{hostname}{health_path}',
            180 if first else 30,
            revision,
        )
    return status


def retire_slot(path, slot):
    target = slot_path(path, slot)
    network = slot_network(path, slot)
    disconnect_network('nextnode-caddy', network)
    if pg := postgres_container(path):
        disconnect_network(pg, network)
    if (target / 'compose.json').exists():
        compose(target, 'down', '--remove-orphans')


def retire_previous(path, current, previous_slot):
    if previous_slot:
        retire_slot(path, previous_slot)
    else:
        disconnect_network('nextnode-caddy', f'{path.name}_default')
        if current.get('postgres'):
            compose(path, 'up', '--detach', '--remove-orphans')
    if not current.get('postgres') and (path / 'compose.json').exists():
        compose(path, 'down', '--remove-orphans')


def apply_cutover(path, request, candidate_slot, previous, first=False):
    if database := request.get('postgres'):
        ensure_postgres(path, database, previous)
    stage_slot(path, candidate_slot, request)
    routes = switch_caddy(path, request, candidate_slot)
    return verify_public_routes(routes, request['revision'], first=first)


def restore(path, previous, candidate_slot):
    if previous:
        previous_slot = slot_of(previous)
        if previous_slot:
            if previous.get('postgres'):
                ensure_postgres(path, previous['postgres'], previous)
        else:
            ensure_legacy(path, previous)
            if not previous.get('postgres'):
                compose(path, 'up', '--detach', '--remove-orphans')
        routes = switch_caddy(path, previous, previous_slot)
        verify_public_routes(routes, previous['revision'])
        retire_slot(path, candidate_slot)
        if previous_slot and not previous.get('postgres') and (path / 'compose.json').exists():
            compose(path, 'down', '--remove-orphans')
        return f"restored {previous['revision']}"
    fragment = CADDY / f'{path.name}.conf'
    fragment.unlink(missing_ok=True)
    reload_caddy()
    retire_slot(path, candidate_slot)
    if (path / 'compose.json').exists():
        disconnect_network('nextnode-caddy', f'{path.name}_default')
        compose(path, 'down', '--remove-orphans')
    return 'removed the first unhealthy application release'


def release(request):
    project = request['project']
    revision = request['revision']
    if not PROJECT.fullmatch(project) or not REVISION.fullmatch(revision):
        raise RuntimeError('invalid platform application or revision')
    path = ROOT / 'apps' / project
    path.mkdir(exist_ok=True)
    with release_lock(path / 'postgres.lock', fcntl.LOCK_EX | fcntl.LOCK_NB):
        with release_lock(ROOT / 'release.lock'):
            return apply_release(path, request)


def apply_release(path, request):
    revision = request['revision']
    active = path / 'active.json'
    pending = path / 'pending.json'
    previous = record(active)
    previous_slot = slot_of(previous)
    candidate_slot = next_slot(previous)
    if pending.exists():
        marker = pending.read_text(encoding='utf-8')
        # The previous host program wrote only a revision to the pending file.
        transaction = None if REVISION.fullmatch(marker) else json.loads(marker)
        if transaction and transaction['slot'] == previous_slot:
            retire_previous(path, previous, transaction['previousSlot'])
            print('Finished cleanup of the interrupted release', file=sys.stderr)
        else:
            print(f'Recovered interrupted release: {restore(path, previous, candidate_slot)}', file=sys.stderr)
        pending.unlink()
    write(pending, json.dumps({'slot': candidate_slot, 'previousSlot': previous_slot}))
    committed = {**request, 'slot': candidate_slot}
    try:
        status = apply_cutover(path, request, candidate_slot, previous, first=previous is None)
        write(active, json.dumps(committed))
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as failure:
        try:
            restored = restore(path, previous, candidate_slot)
        except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as rollback:
            raise RuntimeError(f'Deploy failed: {failure}. Rollback failed: {rollback}') from rollback
        pending.unlink()
        raise RuntimeError(f'Deploy failed: {failure}. Rollback {restored}.') from failure
    try:
        retire_previous(path, committed, previous_slot)
        pending.unlink()
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as error:
        raise RuntimeError(
            f'Revision {revision} is serving on slot {candidate_slot}, '
            f'but retiring the previous slot failed: {error}. '
            f'Retry Release to clean up the superseded slot.'
        ) from error
    return {
        'status': status,
        'revision': revision,
        'previous': previous['revision'] if previous else None,
        'slot': candidate_slot,
    }


def main():
    os.umask(0o077)
    if not (ROOT / 'ready').is_file():
        raise RuntimeError('VPS bootstrap is not ready')
    match sys.argv[1:]:
        case ['backup']:
            backup_applications()
            return
        case ['restore-backup', project, *cluster] if len(cluster) <= 1:
            restore_backup(project, *cluster)
            return
        case []:
            pass
        case _:
            raise RuntimeError('unknown operator command')
    proof = hashlib.sha256(Path('/etc/nextnode-challenge').read_bytes()).hexdigest()
    print(proof, flush=True)
    request = json.loads(sys.stdin.buffer.readline())
    match request['action']:
        case 'ready':
            result = {'ready': True, 'programDigest': sha256_of(Path(__file__))}
        case 'image':
            with release_lock(ROOT / 'release.lock'):
                load_image(request)
            result = {'loaded': request['localReference']}
        case 'release':
            result = release(request)
        case _:
            raise RuntimeError('unknown platform release operation')
    print(json.dumps(result), flush=True)


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError, KeyError, tarfile.TarError) as error:
        print(f'NextNode host: {error}', file=sys.stderr)
        sys.exit(1)
