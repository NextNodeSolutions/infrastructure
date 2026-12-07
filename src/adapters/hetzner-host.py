#!/usr/bin/python3
"""Apply one platform-generated application release on an assigned VPS."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from uuid import uuid4

ROOT = Path('/var/lib/nextnode')
CADDY = ROOT / 'caddy' / 'config'
PROJECT = re.compile(r'app-[0-9]+-[a-z0-9-]+\Z')
REVISION = re.compile(r'[a-f0-9]{40}\Z')
DIGEST = re.compile(r'sha256:[a-f0-9]{64}\Z')
IMAGE = re.compile(r'nextnode/app-[0-9]+-[a-z0-9-]+-[a-z0-9-]+:[a-f0-9]{64}\Z')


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
    return run('/usr/bin/docker', 'compose', '--file', str(path / 'compose.json'), *command)


def load_image(request):
    digest = request['configDigest']
    image = request['localReference']
    if not DIGEST.fullmatch(digest) or not IMAGE.fullmatch(image):
        raise RuntimeError('invalid platform image ID or reference')
    with subprocess.Popen(['/usr/bin/docker', 'image', 'load', '--quiet'], stdin=subprocess.PIPE,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as docker:
        shutil.copyfileobj(sys.stdin.buffer, docker.stdin)
        docker.stdin.close()
        if docker.wait(timeout=300):
            raise RuntimeError('Docker could not import the verified image archive')
    actual = run('/usr/bin/docker', 'image', 'inspect', '--format', '{{.Id}}', digest)
    if actual != digest:
        raise RuntimeError('imported image configuration differs from the verified registry manifest')
    run('/usr/bin/docker', 'image', 'tag', digest, image)


def compose_service(service):
    return {
        'image': service['image'],
        'pull_policy': 'never',
        'restart': 'unless-stopped',
        'cap_drop': ['ALL'],
        'security_opt': ['no-new-privileges:true'],
        'ports': [f"127.0.0.1::{service['port']}"],
        'environment': {
            name: value.replace('$', '$$') for name, value in service['environment'].items()
        },
    }


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP = urllib.request.build_opener(NoRedirect())


def check_health(url, seconds, revision=None):
    deadline = time.monotonic() + seconds
    last = 'no response'
    while True:
        address = f'{url}{"&" if "?" in url else "?"}nextnode_check={uuid4().hex}'
        try:
            request = urllib.request.Request(address, headers={'Cache-Control': 'no-cache'})
            with HTTP.open(request, timeout=5) as response:
                if revision is None or response.headers.get('X-NextNode-Revision') == revision:
                    return response.status
                last = 'unexpected serving revision'
        except urllib.error.HTTPError as error:
            last = f'HTTP {error.code}'
        except (urllib.error.URLError, TimeoutError) as error:
            last = str(error)
        if time.monotonic() >= deadline:
            raise RuntimeError(f'health check for {url} failed: {last}')
        time.sleep(2)


def caddy(*command):
    return run('/usr/bin/docker', 'exec', 'nextnode-caddy', 'caddy', *command)


def reload_caddy():
    caddy('validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile')
    caddy('reload', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile',
          '--address', 'unix//run/nextnode/admin.sock')


def route_lines(path, revision, route, port):
    hostname = route['hostname']
    lines = [f'{hostname} {{']
    if material := route.get('certificate'):
        base = f'{path.name}-{revision}-{hostname}'
        write(CADDY / f'{base}.crt', material['certificate'])
        write(CADDY / f'{base}.key', material['privateKey'])
        lines.append(f'  tls /etc/caddy/{base}.crt /etc/caddy/{base}.key')
    lines.extend([f'  header X-NextNode-Revision {revision}',
                  f'  reverse_proxy 127.0.0.1:{port}', '}'])
    return lines


def apply(path, request, first=False):
    revision = request['revision']
    services = request['services']
    configuration = {'name': path.name, 'services': {
        service['name']: compose_service(service) for service in services
    }}
    write(path / 'compose.json', json.dumps(configuration))
    routes = []
    lines = []
    for service in services:
        name = service['name']
        compose(path, 'up', '--detach', '--no-deps', name)
        port = compose(path, 'port', name, str(service['port'])).removeprefix('127.0.0.1:')
        if not port.isdecimal():
            raise RuntimeError(f'{name} has no loopback port')
        check_health(f"http://127.0.0.1:{port}{service['healthPath']}", 60)
        if route := service.get('route'):
            lines.extend(route_lines(path, revision, route, port))
            routes.append(route)
    write(CADDY / f'{path.name}.conf', '\n'.join(lines))
    reload_caddy()
    status = 200
    for route in routes:
        status = check_health(f"https://{route['hostname']}{route['healthPath']}",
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
    except (RuntimeError, OSError, subprocess.SubprocessError) as failure:
        try:
            restored = restore(path, previous)
        except (RuntimeError, OSError, subprocess.SubprocessError) as rollback:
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
                result = {'ready': True}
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
    except (RuntimeError, OSError, subprocess.SubprocessError, ValueError, KeyError) as error:
        print(f'NextNode host: {error}', file=sys.stderr)
        sys.exit(1)
