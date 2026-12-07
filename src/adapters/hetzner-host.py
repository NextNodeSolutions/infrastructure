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


def run(*command, input_file=None):
    result = subprocess.run(command, stdin=input_file, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, check=False, timeout=300)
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


def compose(path, *command):
    return run('/usr/bin/docker', 'compose', '--env-file', '/dev/null',
               '--file', str(path / 'compose.json'), *command)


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


def compose_service(service, alias):
    return {
        'image': service['image'],
        'pull_policy': 'never',
        'restart': 'unless-stopped',
        'cap_drop': ['ALL'],
        'security_opt': ['no-new-privileges:true'],
        'networks': {'default': {'aliases': [alias]}},
        'environment': {
            name: value.replace('$', '$$') for name, value in service['environment'].items()
        },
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


def apply(path, request, first=False):
    revision = request['revision']
    services = request['services']
    configuration = {'name': path.name, 'services': {
        service['name']: compose_service(service, service_alias(path, service['name']))
        for service in services
    }}
    write(path / 'compose.json', json.dumps(configuration))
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
