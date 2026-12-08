#!/usr/bin/env python3
"""Local update of the 3D landscape on the Mac: the node's BLK suffix and the published dataset.

The node publishes the 3D landscape (scripts/landscape_node_update.py). This brings the Mac's copies
level with it, without extracting or building anything here (docs/landscape-auto-update.md):

  blk       append the node BLK's new records to the working BLK (sync_blk_append.py, which first
            proves the two share their prefix)
  dataset   make landscape_<tip>/ for the dataset the site serves: files the previous local dataset
            already has are APFS clones of it (no space), only the new ones are downloaded
  both      blk, then dataset (the default)

A remount gives the 4T drive a new device number, which blk_chunk_hashes.py refuses. When only the
device number of the working BLK changed, the BLK is rehashed and used if every chunk hash is unchanged.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / 'scripts'))
import blk_chunk_hashes as chunks  # noqa: E402

DATA = Path('/Volumes/4T Data/buv_render')
NODE = '/home/umbrel/utxo-landscape-auto'
NODE_SSH = 'umbrel@192.168.8.234'
SITE = 'https://bitcoinlandscape.com'
USER_AGENT = 'utxo-landscape-local-update/1'
DATASET_DIR = re.compile(r'^landscape_(\d+)$')
CONTROL = f'/tmp/landscape-local-update-{os.getpid()}'


class Stop(Exception):
    pass


def require(ok, detail):
    if not ok:
        raise Stop(detail)


def read_json(path):
    return json.loads(Path(path).read_text())


def fetch(url, timeout=600):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Cache-Control': 'no-cache'}),
                                timeout=timeout) as r:
        return r.read()


def refresh_after_remount(blk, manifest):
    """Rescan a BLK's chunk manifest when only its device number changed (the drive remounted).

    blk_chunk_hashes.py refuses any identity change. A remount changes st_dev alone; then the file is
    rehashed, and the new hashes must equal the recorded ones. Anything else stops."""
    old = read_json(manifest)
    now = chunks.snapshot(blk)
    if old['source'] == now:
        return 'unchanged'
    same = all(old['source'][k] == now[k] for k in ('ino', 'size', 'mtime_ns', 'ctime_ns'))
    require(same, f'{blk} differs from its chunk manifest beyond the device number; review it, then rescan by hand')
    new, _ = chunks.refresh(blk, manifest, scan=True, chunk_bytes=old['chunk_bytes'], persist=False)
    require(new['chunk_bytes'] == old['chunk_bytes'] and new['hashes'] == old['hashes'],
            f'{blk} was rescanned after a remount and its chunk hashes changed')
    with chunks.locked(Path(manifest)):
        chunks.atomic_save(Path(manifest), new)
    return f'rescanned after a remount (device {old["source"]["dev"]} -> {now["dev"]}), hashes unchanged'


def update_blk(args):
    blk = args.data / 'changes.blk1.full964k'
    manifest = Path(str(blk) + '.chunks.json')
    print('chunk manifest:', refresh_after_remount(blk, manifest))
    run = args.data / 'landscape_local' / ('sync-' + datetime.datetime.now().strftime('%Y%m%d-%H%M%S'))
    run.parent.mkdir(exist_ok=True)
    spec = {'sshHost': NODE_SSH, 'nodeBlk': f'{NODE}/data/changes.blk1', 'nodeCheckpoint': f'{NODE}/data/checkpoint_v3.utxo',
            'nodeChunkManifest': f'{NODE}/data/changes.blk1.chunks.json', 'nodeLock': f'{NODE}/data/.extract.lock',
            'localBlk': str(blk), 'localChunkManifest': str(manifest), 'localLock': str(args.data / '.blk-append.lock'),
            'runDir': str(run), 'nodeContainer': 'utxo-landscape-auto',
            # Every call goes through one connection: the node refuses new logins after a burst.
            'sshArgv': ['ssh', '-o', 'ControlPath=' + CONTROL, '-o', 'ControlMaster=no', '-o', 'BatchMode=yes'],
            'remotePythonArgv': ['python3', '-'],
            'nodeInspectArgv': ['env', f'LANDSCAPE_NODE_DIR={NODE}', 'python3', f'{NODE}/repo/scripts/landscape_node_update.py', 'inspect'],
            'localImmutable': False, 'nodeImmutable': False}
    spec_path = run.parent / (run.name + '.json')
    chunks.atomic_save(spec_path, spec)
    # sshpass -e reads the node password from SSHPASS: never in argv, logs or files.
    env = {**os.environ, 'SSHPASS': Path(os.path.expanduser('~/.config/buv-node/ssh-password')).read_text().strip()}
    # A master connection that outlives this login (ControlPersist), for the sync's own ssh calls.
    subprocess.run(['sshpass', '-e', 'ssh', '-o', 'ControlMaster=yes', '-o', 'ControlPersist=600', '-o', 'ControlPath=' + CONTROL,
                    '-o', 'ConnectTimeout=30', '-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no',
                    '-o', 'StrictHostKeyChecking=yes', '-o', 'ServerAliveInterval=30', NODE_SSH, 'true'], env=env, check=True)
    try:
        for argv in (['prepare', '--manifest', str(spec_path)], ['apply', '--run', str(run)]):
            subprocess.run([sys.executable, str(REPO / 'scripts/sync_blk_append.py'), *argv], check=True)
    finally:
        subprocess.run(['ssh', '-o', 'ControlPath=' + CONTROL, '-O', 'exit', NODE_SSH], stderr=subprocess.DEVNULL)
    result = read_json(run / 'result.json')
    print(f'BLK {result["status"]}: {result["oldTip"]} -> {result["nextTip"]} (+{result["appendedBytes"]} bytes)')
    return result


def local_datasets(data):
    found = []
    for d in data.iterdir():
        m = DATASET_DIR.match(d.name)
        if m and (d / 'manifest.json').exists():
            found.append((int(m.group(1)), d))
    return [d for _, d in sorted(found)]


def files_of(d):
    """file -> sha256 of a dataset's snapshots and chunks."""
    m = read_json(d / 'manifest.json')
    c = read_json(d / 'chunks.json')
    return {e['file']: e['sha256'] for e in m['snapshots'] + c['chunks']}


def update_dataset(args):
    current = json.loads(fetch(SITE + '/dataset/index.json'))['current']
    out = args.data / f'landscape_{current["tip"]}'
    url = SITE + f'/dataset/{current["id"]}/'
    manifest = fetch(url + 'manifest.json')
    if (out / 'manifest.json').exists():
        require((out / 'manifest.json').read_bytes() == manifest, f'{out} exists and holds another dataset than {current["id"]}')
        print(f'{out.name} already holds {current["id"]}')
        return out
    previous = [d for d in local_datasets(args.data) if d != out]
    require(previous, f'no local dataset under {args.data} to clone from')
    prev = previous[-1]
    prev_files = files_of(prev)
    tmp = args.data / f'landscape_{current["tip"]}.download'
    tmp.mkdir(exist_ok=True)
    (tmp / 'snapshots').mkdir(exist_ok=True)
    (tmp / 'chunks').mkdir(exist_ok=True)
    (tmp / 'manifest.json').write_bytes(manifest)
    m = json.loads(manifest)
    for name in ['chunks.json', 'rows.bin', 'blocktimes.bin'] + (['blocktimes-delta.bin'] if 'blocktimesDelta' in m['files'] else []):
        if not (tmp / name).exists():
            (tmp / name).write_bytes(fetch(url + name))
    want = files_of(tmp)
    cloned = downloaded = size = 0
    started = time.time()
    for file, sha in sorted(want.items()):
        path = tmp / file
        if path.exists() and path.stat().st_size and hashlib.sha256(path.read_bytes()).hexdigest() == sha:
            continue  # a rerun after an interruption
        if prev_files.get(file) == sha:
            subprocess.run(['cp', '-c', str(prev / file), str(path)], check=True)  # an APFS clone: no data copied
            cloned += 1
            continue
        body = fetch(url + file)
        require(hashlib.sha256(body).hexdigest() == sha, f'{file} of {current["id"]} does not match its table')
        path.write_bytes(body)
        downloaded += 1
        size += len(body)
    os.replace(tmp, out)
    print(f'{out.name}: {current["id"]}, {downloaded} files downloaded ({size / 1e6:.0f} MB), {cloned} cloned from {prev.name}, '
          f'{time.time() - started:.0f} s')
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('what', nargs='?', choices=('both', 'blk', 'dataset'), default='both')
    p.add_argument('--data', type=Path, default=DATA)
    args = p.parse_args()
    try:
        if args.what in ('both', 'blk'):
            update_blk(args)
        if args.what in ('both', 'dataset'):
            update_dataset(args)
    except (Stop, subprocess.CalledProcessError) as e:
        print('stopped: ' + str(e), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
