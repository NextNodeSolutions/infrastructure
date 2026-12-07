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
from pathlib import Path, PurePosixPath
from uuid import uuid4

ROOT = Path('/var/lib/nextnode')
CADDY = ROOT / 'caddy' / 'config'
PROJECT = re.compile(r'app-[0-9]+-[a-z0-9-]+\Z')
REVISION = re.compile(r'[a-f0-9]{40}\Z')
DIGEST = re.compile(r'sha256:[a-f0-9]{64}\Z')
IMAGE = re.compile(r'nextnode/app-[0-9]+-[a-z0-9-]+-[a-z0-9-]+:sha-[a-f0-9]{64}\Z')
REGISTRY_IMAGE = re.compile(r'ghcr\.io/[a-z0-9_./-]+:i-was-a-digest\Z')
POSTGRES_IMAGE = 'postgres:18.4-bookworm@sha256:882236b897e39051d2368c5ccc6cda944904723506b2dfc97f2a8f5bc9afa382'
POSTGRES_VOLUME = '/var/lib/postgresql'
WALG_URL = 'https://github.com/wal-g/wal-g/releases/download/v3.0.10/wal-g-pg-22.04-amd64'
WALG_DIGEST = 'ef16ca5fc079feab65c79cfdb75d80ce0d84622a3ab25b1fd2c8a3b9f1e0d9e5'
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
    return run('/usr/bin/docker', 'compose', '--env-file', '/dev/null',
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
        run('/usr/bin/docker', 'image', 'load', '--quiet', input_file=archive)
    run('/usr/bin/docker', 'image', 'tag', source, image)


def service_alias(path, service):
    name = f'{path.name}/{service}'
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
    return run('/usr/bin/docker', 'exec', 'nextnode-caddy', 'caddy', *command)


def reload_caddy():
    caddy('validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
    caddy('reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile',
          '--address', 'unix//run/nextnode/admin.sock')


def caddy_networks():
    return json.loads(run('/usr/bin/docker', 'container', 'inspect', '--format',
                          '{{json .NetworkSettings.Networks}}', 'nextnode-caddy'))


class ServiceStarting(Exception):
    pass


def service_url(path, service):
    name = service['name']
    container = compose(path, 'ps', '--quiet', name)
    if not container:
        raise ServiceStarting(f'{name} has no running container')
    template = '{{(index .NetworkSettings.Networks "' + path.name + '_default").IPAddress}}'
    address = run('/usr/bin/docker', 'container', 'inspect', '--format', template, container)
    if not address:
        raise ServiceStarting(f'{name} has no container address yet')
    ip = ipaddress.IPv4Address(address)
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


def wal_g_binary():
    binary = ROOT / f'wal-g-{WALG_DIGEST}'
    if binary.exists():
        with binary.open('rb') as program:
            if hashlib.file_digest(program, 'sha256').hexdigest() != WALG_DIGEST:
                raise RuntimeError('installed WAL-G checksum differs from the release program')
        return binary
    with tempfile.TemporaryDirectory(dir=ROOT) as directory:
        download = Path(directory) / 'wal-g'
        with urllib.request.urlopen(WALG_URL, timeout=30) as response, download.open('wb') as output:
            shutil.copyfileobj(response, output)
        with download.open('rb') as program:
            if hashlib.file_digest(program, 'sha256').hexdigest() != WALG_DIGEST:
                raise RuntimeError('downloaded WAL-G checksum differs from the release program')
        download.chmod(0o755)
        os.replace(download, binary)
    return binary


def postgres_service(path, database):
    setup = path / 'postgres-init.sh'
    write(setup, POSTGRES_INIT)
    setup.chmod(0o755)
    service = {
        'image': POSTGRES_IMAGE,
        'restart': 'unless-stopped',
        'security_opt': ['no-new-privileges:true'],
        'environment': environment_of(database['environment']),
        'volumes': [
            f'postgres:{POSTGRES_VOLUME}',
            f'{setup}:/docker-entrypoint-initdb.d/nextnode.sh:ro',
        ],
    }
    if database['backups']:
        binary = wal_g_binary()
        service['volumes'].append(f'{binary}:/usr/local/bin/wal-g:ro')
        service['command'] = [
            'postgres', '-c', 'archive_mode=on', '-c', 'archive_timeout=60',
            '-c', 'archive_command=wal-g wal-push %p',
        ]
    return service


def start_postgres(path):
    compose(path, 'up', '--detach', '--no-deps', 'postgres')
    deadline = time.monotonic() + 90
    while True:
        result = subprocess.run(
            ['/usr/bin/docker', 'compose', '--env-file', '/dev/null',
             '--file', str(path / 'compose.json'), 'exec', '-T', 'postgres',
             'pg_isready', '--host', '127.0.0.1', '--username', 'postgres', '--dbname', 'nextnode'],
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False, timeout=10,
        )
        if result.returncode == 0:
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f'PostgreSQL for {path.name} did not become ready: {result.stderr.decode().strip()}')
        time.sleep(2)


def backup_postgres(path):
    previous = record(path / 'active.json')
    if not previous or not (previous.get('postgres') or {}).get('backups'):
        return
    if (path / 'pending.json').exists():
        raise RuntimeError(f'{path.name} has an unfinished release')
    command = ('exec', '-T', '--user', 'postgres', 'postgres')
    compose(path, *command, 'sh', '-ec', 'exec wal-g backup-push "$PGDATA" --wait-for-archive', timeout=900)
    compose(path, *command, 'sh', '-ec', '''
        dump=$(mktemp)
        trap 'rm -f -- "$dump"' EXIT
        pg_dump --format=custom --dbname=nextnode --file="$dump"
        wal-g st put "$dump" "dumps/$(date -u +%Y%m%dT%H%M%SZ).dump"
    ''', timeout=900)
    print(f'{path.name}: uploaded physical and logical backups', flush=True)


def backup_applications():
    failures = []
    for path in sorted((ROOT / 'apps').iterdir()):
        if not PROJECT.fullmatch(path.name):
            continue
        try:
            with (ROOT / 'release.lock').open('a', encoding='utf-8') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                backup_postgres(path)
        except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as error:
            failures.append(f'{path.name}: {error}')
    if failures:
        raise RuntimeError('; '.join(failures))


def restore_backup(project):
    if not PROJECT.fullmatch(project):
        raise RuntimeError('invalid application for PostgreSQL restore')
    source = record(ROOT / 'apps' / project / 'active.json')
    database = source.get('postgres') if source else None
    if not database or not database['backups']:
        raise RuntimeError(f'{project} has no active PostgreSQL backup configuration')
    path = ROOT / f'restore-{uuid4().hex}'
    path.mkdir()
    service = postgres_service(path, database)
    service['command'] = ['postgres', '-c', 'archive_mode=off']
    service['restart'] = 'no'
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
    start_postgres(path)
    print(f'{path.name}: PostgreSQL accepts connections on its private Compose network')


def apply(path, request, first=False):
    revision = request['revision']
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
    routes = []
    lines = []
    for service in services:
        name = service['name']
        compose(path, 'up', '--detach', '--no-deps', name)
        wait_for_health(lambda: service_url(path, service), f'{path.name}/{name}', 60)
        if route := service.get('route'):
            upstream = f"{service_alias(path, name)}:{service['port']}"
            lines.extend(route_lines(path, revision, route, upstream))
            routes.append((route['hostname'], service['healthPath']))
    network = f'{path.name}_default'
    if network not in caddy_networks():
        run('/usr/bin/docker', 'network', 'connect', network, 'nextnode-caddy')
    write(CADDY / f'{path.name}.conf', '\n'.join(lines))
    reload_caddy()
    status = 200
    for hostname, health_path in routes:
        status = check_health(f"https://{hostname}{health_path}",
                              180 if first else 30, revision)
    compose(path, 'up', '--detach', '--remove-orphans')
    return status


def restore(path, previous):
    if previous:
        apply(path, previous)
        return f"restored {previous['revision']}"
    fragment = CADDY / f'{path.name}.conf'
    fragment.unlink(missing_ok=True)
    reload_caddy()
    if (path / 'compose.json').exists():
        network = f'{path.name}_default'
        if network in caddy_networks():
            run('/usr/bin/docker', 'network', 'disconnect', network, 'nextnode-caddy')
        compose(path, 'down')
    return 'removed the first unhealthy application release'


def release(request):
    project = request['project']
    revision = request['revision']
    if not PROJECT.fullmatch(project) or not REVISION.fullmatch(revision):
        raise RuntimeError('invalid platform application or revision')
    path = ROOT / 'apps' / project
    path.mkdir(exist_ok=True)
    active = path / 'active.json'
    pending = path / 'pending.json'
    previous = record(active)
    if pending.exists():
        print(f'Recovered interrupted release: {restore(path, previous)}', file=sys.stderr)
        pending.unlink()
    write(pending, revision)
    try:
        status = apply(path, request, first=previous is None)
        write(active, json.dumps(request))
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as failure:
        try:
            restored = restore(path, previous)
        except (RuntimeError, OSError, subprocess.SubprocessError, ValueError) as rollback:
            raise RuntimeError(f'Deploy failed: {failure}. Rollback failed: {rollback}') from rollback
        pending.unlink()
        raise RuntimeError(f'Deploy failed: {failure}. Rollback {restored}.') from failure
    pending.unlink()
    return {'status': status, 'revision': revision,
            'previous': previous['revision'] if previous else None}


def main():
    os.umask(0o077)
    if not (ROOT / 'ready').is_file():
        raise RuntimeError('VPS bootstrap is not ready')
    match sys.argv[1:]:
        case ['backup']:
            backup_applications()
            return
        case ['restore-backup', project]:
            with (ROOT / 'release.lock').open('a', encoding='utf-8') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                restore_backup(project)
            return
        case []:
            pass
        case _:
            raise RuntimeError('unknown operator command')
    proof = hashlib.sha256(Path('/etc/nextnode-challenge').read_bytes()).hexdigest()
    print(proof, flush=True)
    with (ROOT / 'release.lock').open('a', encoding='utf-8') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        request = json.loads(sys.stdin.buffer.readline())
        match request['action']:
            case 'ready':
                with Path(__file__).open('rb') as program:
                    result = {'ready': True, 'programDigest': hashlib.file_digest(program, 'sha256').hexdigest()}
            case 'image':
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
