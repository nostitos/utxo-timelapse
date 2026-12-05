#!/usr/bin/env python3
"""Automatic 3D landscape update: new blocks from the node to a live dataset, with no deploy.

docs/landscape-auto-update.md describes the schedule, the gates and recovery. Commands:

  run        one update, when the node is at least minBlocks ahead (the schedule runs this)
  status     state, the unfinished run and the last reports
  rollback   point the site back at the previous dataset (R2 object landscape/current.json)
  init       write config.json and state.json for the published dataset (once)
  inspect    docker-inspect stand-in for sync_blk_append.py (internal)

Runs with the R2 venv's Python (boto3). The Mac extracts the new blocks from the node's Bitcoin Core
REST port through an SSH tunnel, appends them to the working BLK (sync_blk_append.py), builds,
checks and uploads a new dataset, then names it in landscape/current.json, which the landscape
Worker reads within a minute. Each stage is recorded in the run's run.json; a failed gate stops the
run and is reported, and the next run resumes it from the stage that failed. Never touches the 2D
video, the history or the owner data.
"""
import argparse
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SCRIPTS = REPO / 'scripts'
sys.path.insert(0, str(SCRIPTS))
import blk_chunk_hashes as chunks  # noqa: E402

AUTO = Path(os.environ.get('LANDSCAPE_AUTO_DIR', '/Volumes/4T Data/buv_render/landscape_auto'))
GiB = 1 << 30
POINTER_KEY = 'landscape/current.json'
POINTER_FORMAT = 'utxo-landscape-current-1'
STAGES = ('extract', 'sync', 'build', 'totals', 'verify', 'publish', 'release', 'retain')
DATASET_DIR = re.compile(r'^landscape_\d+(?:\.partial-\d+)?$')
DEFAULT_CONFIG = {
    'dataDir': '/Volumes/4T Data/buv_render',
    'buv': str(REPO / 'build_auto/buv'),
    'python': '/Users/t/.local/share/buv-r2/venv/bin/python',
    'nodeSsh': 'umbrel@192.168.8.234',
    'nodePasswordFile': '~/.config/buv-node/ssh-password',
    'tunnelPort': 18343,
    'confirmations': 6,
    'minBlocks': 100,
    'minFreeGiB': 110,
    'minAvailableMemGiB': 8,
    'historyEnd': 974310,
    'rendererCheckpoint': '/Volumes/4T Data/buv_render/renderer_before_972900.bin',
    'pinnedDatasets': ['landscape_972052', 'landscape_971587'],
    'keepRollbacks': 1,
    'retention': False,
    'pointerRetained': 12,
    'liveHosts': ['https://bitcoinlandscape.com', 'https://www.bitcoinlandscape.com',
                  'https://3d.bitcointimelapse.com', 'https://utxo-landscape.nostisos.workers.dev'],
    'liveWaitSeconds': 300,
}
# The November 2026 extraction settings; utxo_to_change reads only the chain and file fields.
EXTRACT_CONFIG = {
    'utxoToChangeNumThreads': 12, 'utxoToChangeNumResources': 24, 'imageWidth': 3840, 'imageHeight': 2160,
    'graphRect': [0, 10, 3720, 2072], 'minSatoshi': 1, 'maxSatoshi': 1000000000000, 'skipBlocks': 0,
    'repeatLastBlockTimes': 60, 'startShowAtBlockHeight': 0, 'endShowAtBlockHeight': 0,
    'connectionIpAddr': '127.0.0.1', 'connectionSocket': 12987, 'colorMap': 'turbo', 'colorUpperValueLimit': 500,
    'colorHighlightRGB': [255, 255, 255], 'colorBackgroundRGB': [0, 0, 0], 'checkpointIntervalBlocks': 5000,
    'allowBlkFileTruncate': False, 'xAxisMode': 'linear', 'epochBlocks': 210000, 'epochRatio': 0.5,
    'compressLowSatoshi': True,
}


class Gate(Exception):
    """A failed check: the run stops and the report names the gate."""

    def __init__(self, gate, detail):
        super().__init__(gate + ': ' + detail)
        self.gate, self.detail = gate, detail


def require(ok, gate, detail):
    if not ok:
        raise Gate(gate, detail)


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')


def read_json(path):
    return json.loads(Path(path).read_text())


def save(path, value):
    chunks.atomic_save(Path(path), value)


def subsidy(height):
    halvings = height // 210000
    return (50 * 100_000_000) >> halvings if halvings < 64 else 0


def checkpoint_header(path):
    """(tip, blk size, last record offset, block hash hex) of a UTX3 updater checkpoint."""
    with open(path, 'rb') as f:
        header = f.read(56)
    require(len(header) == 56, 'updater state', f'{path} is too short for a UTX3 header')
    magic, tip, size, offset, blockhash = struct.unpack('<4sIQQ32s', header)
    require(magic == b'UTX3' and offset < size, 'updater state', f'{path} is not a UTX3 checkpoint')
    return tip, size, offset, blockhash.hex()


def tip_sats(manifest):
    t = manifest['tipTotals']
    return t['satsSmall'] + t['satsLarge']


def human(seconds):
    m = round(seconds / 60)
    return f'{m // 60} h {m % 60:02d} min' if m >= 60 else f'{m} min'


USER_AGENT = 'utxo-landscape-auto-update/1'


def fetch(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': USER_AGENT}), timeout=60) as r:
        return r.read()


class Settings:
    def __init__(self):
        self.config = {**DEFAULT_CONFIG, **(read_json(AUTO / 'config.json') if (AUTO / 'config.json').exists() else {})}
        self.data = Path(self.config['dataDir'])

    def __getitem__(self, key):
        return self.config[key]


def load_state():
    return read_json(AUTO / 'state.json')


def save_state(state):
    save(AUTO / 'state.json', state)


# ---- node -------------------------------------------------------------------------------------

class Node:
    """The node's Bitcoin Core REST port, through an SSH tunnel opened on first use."""

    def __init__(self, cfg, log):
        self.cfg, self.log, self.proc = cfg, log, None
        self.url = f'http://127.0.0.1:{cfg["tunnelPort"]}'

    def ensure(self):
        if self.proc and self.proc.poll() is None:
            return self
        password = Path(os.path.expanduser(self.cfg['nodePasswordFile'])).read_text().strip()
        argv = ['sshpass', '-e', 'ssh', '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=30',
                '-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no', '-o', 'StrictHostKeyChecking=yes',
                '-o', 'ServerAliveInterval=30', '-L', f'127.0.0.1:{self.cfg["tunnelPort"]}:127.0.0.1:8332', self.cfg['nodeSsh']]
        # sshpass -e reads the password from SSHPASS: never in argv, logs or files.
        self.proc = subprocess.Popen(argv, env={**os.environ, 'SSHPASS': password}, stdin=subprocess.DEVNULL,
                                     stdout=subprocess.DEVNULL, stderr=self.log)
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            require(self.proc.poll() is None, 'node', f'the SSH tunnel to {self.cfg["nodeSsh"]} exited ({self.proc.returncode})')
            with contextlib.suppress(OSError):
                self.get('/rest/chaininfo.json')
                return self
            time.sleep(1)
        raise Gate('node', f'no answer from Bitcoin Core REST through the tunnel to {self.cfg["nodeSsh"]}')

    def get(self, path):
        with urllib.request.urlopen(self.url + path, timeout=30) as r:
            return json.loads(r.read())

    def chaininfo(self):
        return self.ensure().get('/rest/chaininfo.json')

    def blockhash(self, height):
        return self.ensure().get(f'/rest/blockhashbyheight/{height}.json')['blockhash']

    def target(self):
        info = self.chaininfo()
        require(info['blocks'] == info['headers'] and not info.get('initialblockdownload'), 'node',
                f'Bitcoin Core is not synced (blocks {info["blocks"]}, headers {info["headers"]})')
        return info['blocks'] - self.cfg['confirmations'], info['blocks']

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                self.proc.wait(10)


# ---- runs -------------------------------------------------------------------------------------

class Run:
    def __init__(self, path):
        self.dir = Path(path)
        self.record = read_json(self.dir / 'run.json')

    @classmethod
    def create(cls, **fields):
        name = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
        d = AUTO / 'runs' / name
        d.mkdir(parents=True)
        save(d / 'run.json', {'name': name, 'started': now_utc(), 'stages': {}, **fields})
        return cls(d)

    def done(self, stage):
        return stage in self.record['stages']

    def mark(self, stage, result):
        self.record['stages'][stage] = {'at': now_utc(), **result}
        self.record.pop('failed', None)
        save(self.dir / 'run.json', self.record)

    def fail(self, gate, detail):
        self.record['failed'] = {'at': now_utc(), 'gate': gate, 'detail': detail}
        save(self.dir / 'run.json', self.record)

    def fresh(self, name):
        """A new directory in the run for one attempt of a stage; earlier attempts stay for diagnosis."""
        path = self.dir / name
        n = 1
        while path.exists():
            n += 1
            path = self.dir / f'{name}-{n}'
        path.mkdir()
        return path

    def command(self, name, argv, env=None, check=True):
        """Run argv with its output in <name>.log; returns (exit code, log path)."""
        log = self.dir / (name + '.log')
        if log.exists():
            log.rename(self.dir / f'{name}.{int(time.time())}.log')
        start = time.monotonic()
        with log.open('xb') as f:
            rc = subprocess.run(argv, cwd=REPO, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT,
                                env={**os.environ, **(env or {})}).returncode
        self.event(name, rc=rc, seconds=round(time.monotonic() - start, 1))
        if check:
            require(rc == 0, name, f'exit code {rc}; see {log}')
        return rc, log

    def event(self, name, **fields):
        with (self.dir / 'timings.jsonl').open('a') as f:
            f.write(json.dumps({'at': now_utc(), 'event': name, **fields}) + '\n')


def buv(cfg):
    return str(Path(cfg['buv']).expanduser())


def r2_env():
    return {'AWS_REQUEST_CHECKSUM_CALCULATION': 'when_required', 'AWS_RESPONSE_CHECKSUM_VALIDATION': 'when_required'}


# ---- stages -----------------------------------------------------------------------------------

def stage_extract(cfg, state, run, node):
    """Run the v3 updater on clones of the working BLK and its checkpoint, up to tip - confirmations."""
    tip, size, _, blockhash = checkpoint_header(state['updater']['checkpoint'])
    blk = Path(state['blk']['path'])
    require(tip == state['blk']['tip'] and size == blk.stat().st_size, 'updater state',
            f'checkpoint at block {tip} ({size} bytes) does not match the working BLK at {state["blk"]["tip"]} ({blk.stat().st_size} bytes)')
    require(node.blockhash(tip) == blockhash, 'reorg',
            f'block {tip} of the updater checkpoint is no longer in the node\'s best chain; the BLK needs a rebuild from an earlier checkpoint')
    target, node_tip = node.target()
    require(target > tip, 'node', f'the node ({node_tip}) is not ahead of the BLK ({tip})')
    x = run.fresh('extract')
    for src, name in ((blk, 'changes.blk1.v3'), (Path(state['updater']['checkpoint']), 'checkpoint_v3.utxo')):
        subprocess.run(['cp', '-c', str(src), str(x / name)], check=True)  # APFS clones: no copy, no space
    (x / '.extract.lock').touch()
    save(x / 'buv_extract_v3.json', {**EXTRACT_CONFIG, 'bitcoinRpcUrl': node.url, 'blkFile': str(x / 'changes.blk1.v3'),
                                     'checkpointFile': str(x / 'checkpoint_v3.utxo'), 'utxoToChangeEndHeight': target})
    log = x / 'extract.log'
    start = time.monotonic()
    peak = 0
    with log.open('xb') as f:
        proc = subprocess.Popen([buv(cfg), '-ns', '-tc=utxo_to_change', '-cfg=' + str(x / 'buv_extract_v3.json')],
                                cwd=x, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT)
        (x / 'pid').write_text(f'{proc.pid}\n')
        while proc.poll() is None:
            ps = subprocess.run(['ps', '-o', 'rss=', '-p', str(proc.pid)], capture_output=True, text=True).stdout.strip()
            peak = max(peak, int(ps or 0) * 1024)
            time.sleep(5)
    (x / 'rc').write_text(f'{proc.returncode}\n')
    seconds = time.monotonic() - start
    run.event('extract', rc=proc.returncode, seconds=round(seconds, 1), peakGiB=round(peak / GiB, 2))
    require(proc.returncode == 0, 'updater', f'utxo_to_change exited {proc.returncode}; see {log}')
    new_tip, new_size, _, new_hash = checkpoint_header(x / 'checkpoint_v3.utxo')
    require(new_tip == target, 'updater', f'checkpoint at block {new_tip}, expected {target}')
    require(new_size == (x / 'changes.blk1.v3').stat().st_size, 'BLK size',
            f'the extraction BLK has {(x / "changes.blk1.v3").stat().st_size} bytes, its checkpoint records {new_size}')
    node_hash = node.blockhash(new_tip)
    require(node_hash == new_hash, 'tip hash', f'block {new_tip}: updater {new_hash}, node {node_hash}')
    return {'dir': str(x), 'from': tip, 'tip': new_tip, 'hash': new_hash, 'seconds': round(seconds), 'peakGiB': round(peak / GiB, 2)}


def refresh_after_remount(blk, manifest):
    """Rescan a BLK's chunk manifest when only its device number changed (the drive remounted).

    blk_chunk_hashes.py refuses any identity change. A remount changes st_dev alone; then the file is
    rehashed, and the new hashes must equal the recorded ones. Anything else stays a failed gate."""
    old = read_json(manifest)
    now = chunks.snapshot(blk)
    if old['source'] == now:
        return 'unchanged'
    same = all(old['source'][k] == now[k] for k in ('ino', 'size', 'mtime_ns', 'ctime_ns'))
    require(same, 'BLK identity', f'{blk} differs from its chunk manifest beyond the device number; review it, then rescan by hand')
    new, _ = chunks.refresh(blk, manifest, scan=True, chunk_bytes=old['chunk_bytes'], persist=False)
    require(new['chunk_bytes'] == old['chunk_bytes'] and new['hashes'] == old['hashes'], 'BLK identity',
            f'{blk} was rescanned after a remount and its chunk hashes changed')
    with chunks.locked(Path(manifest)):
        save(manifest, new)
    return f'rescanned after a remount (device {old["source"]["dev"]} -> {now["dev"]}), hashes unchanged'


def stage_sync(cfg, state, run, node):
    x = Path(run.record['stages']['extract']['dir'])
    blk = state['blk']
    remount = refresh_after_remount(blk['path'], blk['manifest'])
    chunks.refresh(x / 'changes.blk1.v3', x / 'changes.blk1.v3.chunks.json', scan=True)
    py = cfg['python']
    spec = {'sshHost': 'mac-extract', 'nodeBlk': str(x / 'changes.blk1.v3'), 'nodeCheckpoint': str(x / 'checkpoint_v3.utxo'),
            'nodeChunkManifest': str(x / 'changes.blk1.v3.chunks.json'), 'nodeLock': str(x / '.extract.lock'),
            'localBlk': blk['path'], 'localChunkManifest': blk['manifest'], 'localLock': blk['lock'],
            'runDir': str(run.dir / 'sync'), 'nodeContainer': 'mac-extract',
            'sshArgv': ['sh', '-c', 'exec sh -c "$2"', 'local-node'], 'remotePythonArgv': [py, '-'],
            'nodeInspectArgv': [py, str(Path(__file__).resolve()), 'inspect', str(x)],
            'localImmutable': False, 'nodeImmutable': False}
    # sync_blk_append.py creates its run folder: an earlier attempt that appended is reused, an
    # interrupted append stops the run (manual recovery), and any other attempt is left for diagnosis.
    attempts = sorted(p for p in run.dir.glob('sync*') if p.is_dir())
    sync_dir = next((p for p in attempts if (p / 'result.json').exists()), None)
    for p in attempts:
        require(sync_dir is not None or not (p / 'applying.json').exists(), 'sync',
                f'an append was interrupted in {p}; sync_blk_append.py requires manual recovery')
    if sync_dir is None:
        sync_dir = run.dir / ('sync' if not attempts else f'sync-{len(attempts) + 1}')
        spec['runDir'] = str(sync_dir)
        save(run.dir / 'sync-spec.json', spec)
        run.command('sync_prepare', [py, str(SCRIPTS / 'sync_blk_append.py'), 'prepare', '--manifest', str(run.dir / 'sync-spec.json')])
        run.command('sync_apply', [py, str(SCRIPTS / 'sync_blk_append.py'), 'apply', '--run', str(sync_dir)])
    res = read_json(sync_dir / 'result.json')
    want = run.record['stages']['extract']['tip']
    require(res['status'] == 'appended' and res['oldTip'] == blk['tip'] and res['nextTip'] == want, 'sync',
            f'expected an append from {blk["tip"]} to {want}, got {res}')
    # The BLK and the updater checkpoint now move together to the new tip.
    state['blk']['tip'] = res['nextTip']
    state['updater'] = {'checkpoint': str(x / 'checkpoint_v3.utxo'), 'tip': res['nextTip']}
    save_state(state)
    return {'tip': res['nextTip'], 'appendedBytes': res['appendedBytes'], 'manifest': remount, 'dir': str(sync_dir)}


def explorer_config(cfg, state):
    path = REPO / 'configs/buv_explorer.json'
    require(read_json(path)['blkFile'] == state['blk']['path'], 'config', f'{path} does not read the working BLK {state["blk"]["path"]}')
    return str(path)


def stage_build(cfg, state, run, node):
    tip = run.record['stages']['sync']['tip']
    out = cfg.data / f'landscape_{tip}'
    if out.exists():
        n = 1
        while (cfg.data / f'landscape_{tip}.partial-{n}').exists():
            n += 1
        out.rename(cfg.data / f'landscape_{tip}.partial-{n}')  # an interrupted build; landscape_build needs an empty folder
    dataset_id = f'd{tip}-' + datetime.date.today().strftime('%Y%m%d')
    run.command('landscape_build', [buv(cfg), '-ns', '-tc=landscape_build', '-cfg=' + explorer_config(cfg, state),
                                    '-outDir=' + str(out), f'-end={tip}'])
    m = read_json(out / 'manifest.json')
    require(m['tip'] == tip and m['numBlocks'] == tip + 1, 'build', f'manifest names tip {m["tip"]}, expected {tip}')
    return {'id': dataset_id, 'dir': str(out), 'tip': tip, 'snapshots': len(m['snapshots']), 'tipHash': m['tipHash']}


def published_manifest(cfg, dataset):
    local = Path(dataset['dir']) / 'manifest.json' if dataset.get('dir') else None
    if local and local.exists():
        return read_json(local)
    return json.loads(fetch(cfg['liveHosts'][0] + f'/dataset/{dataset["id"]}/manifest.json'))


def stage_totals(cfg, state, run, node):
    """The coins in the set grow by exactly the block subsidy (fees only move coins)."""
    b = run.record['stages']['build']
    old, new = published_manifest(cfg, state['dataset']), read_json(Path(b['dir']) / 'manifest.json')
    expected = sum(subsidy(h) for h in range(old['tip'] + 1, new['tip'] + 1))
    grew = tip_sats(new) - tip_sats(old)
    require(grew == expected, 'tip totals', f'{old["tip"]} -> {new["tip"]}: the set grew by {grew} sat, the subsidy is {expected} sat')
    count = lambda m: m['tipTotals']['countSmall'] + m['tipTotals']['countLarge']
    return {'from': old['tip'], 'grewSat': grew, 'outputs': count(new), 'btc': tip_sats(new) / 1e8}


def stage_verify(cfg, state, run, node):
    b = run.record['stages']['build']
    rc, log = run.command('landscape_verify', [buv(cfg), '-ns', '-tc=landscape_verify', '-cfg=' + explorer_config(cfg, state),
                                               '-data=' + b['dir'], '-checkpoint=' + cfg['rendererCheckpoint'],
                                               f'-historyBlocks=210000,630000,{cfg["historyEnd"]}'], check=False)
    text = log.read_text(errors='replace')
    require(rc == 0 and 'RESULT: PASS' in text and 'Status: SUCCESS!' in text, 'landscape_verify', f'no RESULT: PASS (exit code {rc}); see {log}')
    return {'log': str(log)}


def r2_check(run, name, argv):
    rc, log = run.command(name, argv, env=r2_env(), check=False)
    text = log.read_text(errors='replace')
    start = text.rfind('\n{')
    summary = json.loads(text[start:] if start >= 0 else text)
    require(rc == 0 and summary.get('problems') == 0, name, f'{summary.get("problems")} problems; see {log}')
    return summary


def stage_publish(cfg, state, run, node):
    """Upload everything but the manifest, check it, then the manifest, and check it all again."""
    b = run.record['stages']['build']
    py, prefix = cfg['python'], 'landscape/' + b['id']
    publish = [py, str(SCRIPTS / 'landscape_r2_publish.py'), b['dir'], '--prefix', prefix, '--workers', '32']
    check = [py, str(SCRIPTS / 'landscape_r2_verify.py'), b['dir'], '--prefix', prefix]
    _, body_log = run.command('r2_publish_body', publish + ['--no-manifest'], env=r2_env())
    r2_check(run, 'r2_verify_body', check + ['--no-manifest'])
    run.command('r2_publish_manifest', publish, env=r2_env())
    full = r2_check(run, 'r2_verify_full', check)
    require(full.get('manifest') is True, 'r2_verify_full', 'the manifest is missing in R2')
    uploaded = None
    with contextlib.suppress(Exception):
        uploaded = json.loads(body_log.read_text().strip().splitlines()[-1]).get('put')
    return {'prefix': prefix, 'uploaded': uploaded}


def r2_client():
    import boto3
    from botocore.config import Config
    from r2_config import ENDPOINT, load_credentials
    key, secret = load_credentials(Path.home() / '.config/utxo-r2/credentials')
    return boto3.client('s3', endpoint_url=ENDPOINT, aws_access_key_id=key, aws_secret_access_key=secret, region_name='auto',
                        config=Config(retries={'max_attempts': 5}, request_checksum_calculation='when_required',
                                      response_checksum_validation='when_required'))


def read_pointer(s3):
    try:
        return json.loads(s3.get_object(Bucket='utxo-video', Key=POINTER_KEY)['Body'].read())
    except s3.exceptions.NoSuchKey:
        return None


def write_pointer(cfg, dataset, previous):
    """Name dataset in landscape/current.json; previous (the current one) joins the retained ids."""
    s3 = r2_client()
    old = read_pointer(s3)
    retained = [previous['id']] + (old['retainedDatasetIds'] if old else [])
    retained = [i for i in dict.fromkeys(retained) if i != dataset['id']][:cfg['pointerRetained']]
    pointer = {'format': POINTER_FORMAT, 'serial': (old['serial'] if old else 0) + 1, 'updatedUtc': now_utc(),
               'dataset': {'id': dataset['id'], 'tip': dataset['tip']}, 'retainedDatasetIds': retained}
    s3.put_object(Bucket='utxo-video', Key=POINTER_KEY, Body=json.dumps(pointer, indent=2).encode() + b'\n',
                  ContentType='application/json', CacheControl='no-store')
    return pointer


def live_check(cfg, dataset):
    """Every hostname names the dataset, and its manifest online equals the local file."""
    deadline = time.monotonic() + cfg['liveWaitSeconds']
    waiting = list(cfg['liveHosts'])
    while waiting and time.monotonic() < deadline:
        for host in list(waiting):
            with contextlib.suppress(Exception):
                req = urllib.request.Request(host + '/dataset/index.json', headers={'Cache-Control': 'no-cache', 'User-Agent': USER_AGENT})
                with urllib.request.urlopen(req, timeout=20) as r:
                    if json.loads(r.read())['current']['id'] == dataset['id']:
                        waiting.remove(host)
        if waiting:
            time.sleep(10)
    require(not waiting, 'live', f'after {cfg["liveWaitSeconds"]} s these hosts do not name {dataset["id"]}: {", ".join(waiting)}')
    local = (Path(dataset['dir']) / 'manifest.json').read_bytes()
    online = fetch(cfg['liveHosts'][0] + f'/dataset/{dataset["id"]}/manifest.json')
    require(hashlib.sha256(online).digest() == hashlib.sha256(local).digest(), 'live', 'the manifest online differs from the local one')


def stage_release(cfg, state, run, node):
    b = run.record['stages']['build']
    dataset = {'id': b['id'], 'dir': b['dir'], 'tip': b['tip']}
    if state['dataset']['id'] != dataset['id']:
        pointer = write_pointer(cfg, dataset, state['dataset'])
        state['rollbacks'] = [state['dataset']] + state['rollbacks']
        state['dataset'] = dataset
        save_state(state)
        run.event('pointer', serial=pointer['serial'])
    live_check(cfg, dataset)
    return {'id': dataset['id'], 'tip': dataset['tip']}


def remove(path, freed):
    path = Path(path)
    if path.is_dir():
        shutil.rmtree(path)
    elif path.exists():
        path.unlink()
    else:
        return
    freed.append(str(path))


def stage_retain(cfg, state, run, node):
    """Delete superseded local copies, when config.json's retention is true (docs/landscape-auto-update.md)."""
    if not cfg['retention']:
        return {'skipped': 'retention is off in config.json'}
    before = shutil.disk_usage(cfg.data).free
    keep = {Path(state['dataset']['dir']).name, *cfg['pinnedDatasets']}
    keep |= {Path(r['dir']).name for r in state['rollbacks'][:cfg['keepRollbacks']] if r.get('dir')}
    freed = []
    for d in sorted(cfg.data.iterdir()):
        if d.is_dir() and DATASET_DIR.match(d.name) and d.name not in keep:
            remove(d, freed)
    for r in state['rollbacks']:
        if r.get('dir') and Path(r['dir']).name not in keep:
            r['dir'] = None
    # Updater payloads: every extraction folder's BLK clone and checkpoint except the current checkpoint's.
    current = Path(state['updater']['checkpoint']).parent
    folders = [Path(p) for p in state.get('legacyExtractDirs', [])] + sorted(p for p in (AUTO / 'runs').glob('*/extract*') if p.is_dir())
    for x in folders:
        if x.resolve() != current.resolve():
            for name in ('changes.blk1.v3', 'checkpoint_v3.utxo', 'checkpoint.utxo.tmp'):
                remove(x / name, freed)
    state['legacyExtractDirs'] = [p for p in state.get('legacyExtractDirs', []) if (Path(p) / 'checkpoint_v3.utxo').exists()]
    save_state(state)
    return {'removed': freed, 'freedGiB': round((shutil.disk_usage(cfg.data).free - before) / GiB, 1)}


STAGE_FUNCTIONS = {name: globals()['stage_' + name] for name in STAGES}


# ---- reports ----------------------------------------------------------------------------------

def report(entry):
    entry = {'at': now_utc(), **entry}
    with (AUTO / 'reports.jsonl').open('a') as f:
        f.write(json.dumps(entry) + '\n')
    print(entry['summary'], flush=True)


def release_summary(run):
    s = run.record['stages']
    b, t = s['build'], s['totals']
    started = datetime.datetime.fromisoformat(run.record['started'])
    took = (datetime.datetime.now(datetime.timezone.utc) - started).total_seconds()
    return (f'3D landscape live at block {b["tip"]:,} (+{b["tip"] - t["from"]:,} blocks), dataset {b["id"]}, '
            f'{t["btc"]:,.2f} BTC in {t["outputs"]:,} outputs; run took {human(took)}.')


# ---- commands ---------------------------------------------------------------------------------

def available_memory():
    out = subprocess.check_output(['vm_stat'], text=True)
    page = int(re.search(r'page size of (\d+)', out).group(1))
    pages = {k.strip(): int(v.strip().rstrip('.')) for k, v in (line.split(':', 1) for line in out.splitlines()[1:] if ':' in line)}
    return page * sum(pages.get(k, 0) for k in ('Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable'))


def preflight(cfg, state, node, resume):
    """None when a run should start or resume, else why not (quietly)."""
    if (AUTO / 'paused').exists():
        return 'paused (remove ' + str(AUTO / 'paused') + ' to resume)'
    load = subprocess.run([buv(cfg), '-ns', '-tc=__load_check__'], capture_output=True, text=True)
    require(load.returncode == 0, 'buv', f'{buv(cfg)} does not start (exit {load.returncode}): {load.stderr.strip()[:300]}')
    if resume:
        return None
    target, node_tip = node.target()
    if target - state['blk']['tip'] < cfg['minBlocks']:
        return f'only {target - state["blk"]["tip"]} new blocks (node at {node_tip}, BLK at {state["blk"]["tip"]})'
    free = shutil.disk_usage(cfg.data).free
    require(free >= cfg['minFreeGiB'] * GiB, 'disk', f'{free / GiB:.0f} GiB free on {cfg.data}, the run needs {cfg["minFreeGiB"]} GiB')
    mem = available_memory()
    require(mem >= cfg['minAvailableMemGiB'] * GiB, 'memory', f'{mem / GiB:.1f} GiB available, the updater needs {cfg["minAvailableMemGiB"]} GiB')
    return None


def cmd_run(args):
    cfg = Settings()
    require(AUTO.is_dir(), 'drive', f'{AUTO} is missing: is the 4T drive mounted?')
    with open(AUTO / 'run.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('another run holds ' + str(AUTO / 'run.lock'))
            return 0
        state = load_state()
        run = None
        with (AUTO / 'driver.log').open('a') as log:
            node = Node(cfg, log)
            try:
                why = preflight(cfg, state, node, resume=bool(state.get('run')))
                if why:
                    save(AUTO / 'last-check.json', {'at': now_utc(), 'started': False, 'why': why})
                    print('no run: ' + why)
                    return 0
                if state.get('run'):
                    run = Run(AUTO / 'runs' / state['run'])
                else:
                    run = Run.create(fromTip=state['blk']['tip'], fromDataset=state['dataset']['id'])
                    state['run'] = run.record['name']
                    save_state(state)
                for stage in STAGES:
                    if run.done(stage):
                        continue
                    print(f'{now_utc()} {stage}', flush=True)
                    run.event(stage + '_start')
                    run.mark(stage, STAGE_FUNCTIONS[stage](cfg, state, run, node))
                    state = load_state()
                run.record['finished'] = now_utc()
                save(run.dir / 'run.json', run.record)
                state['run'] = None
                save_state(state)
                retain = run.record['stages']['retain']
                freed = f' Freed {retain["freedGiB"]} GiB.' if 'freedGiB' in retain else ''
                report({'status': 'released', 'run': run.record['name'], 'summary': release_summary(run) + freed})
                return 0
            except Exception as e:
                gate, detail = (e.gate, e.detail) if isinstance(e, Gate) else ('error', f'{type(e).__name__}: {e}')
                if run:
                    run.fail(gate, detail)
                serving = load_state()['dataset']['id']
                report({'status': 'failed', 'run': run.record['name'] if run else None, 'gate': gate, 'detail': detail,
                        'summary': f'3D update stopped at the {gate} gate: {detail} The site still serves {serving}.'})
                return 1
            finally:
                node.close()


def cmd_status(args):
    state = load_state()
    print(json.dumps({'state': state, 'lastCheck': read_json(AUTO / 'last-check.json') if (AUTO / 'last-check.json').exists() else None},
                     indent=2))
    if state.get('run'):
        print(json.dumps(Run(AUTO / 'runs' / state['run']).record, indent=2))
    if (AUTO / 'reports.jsonl').exists():
        for line in (AUTO / 'reports.jsonl').read_text().splitlines()[-args.reports:]:
            print(json.loads(line)['at'], json.loads(line)['summary'])
    return 0


def cmd_rollback(args):
    cfg = Settings()
    with open(AUTO / 'run.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = load_state()
        require(state['rollbacks'], 'rollback', 'no rollback dataset is recorded')
        back, current = state['rollbacks'][0], state['dataset']
        pointer = write_pointer(cfg, back, current)
        state['dataset'], state['rollbacks'] = back, [current] + state['rollbacks'][1:]
        save_state(state)
        print(f'pointer {pointer["serial"]}: {back["id"]} is current again; {current["id"]} stays servable')
        if back.get('dir'):
            live_check(cfg, back)
            print('live on every hostname')
        report({'status': 'rolled back', 'summary': f'3D landscape rolled back to {back["id"]} by hand.'})
    return 0


def cmd_init(args):
    cfg = Settings()
    AUTO.mkdir(exist_ok=True)
    require(not (AUTO / 'state.json').exists(), 'init', f'{AUTO / "state.json"} exists')
    blk = Path(args.blk)
    tip, size, _, _ = checkpoint_header(args.checkpoint)
    require(size == blk.stat().st_size, 'init', 'the checkpoint does not match the BLK')
    dataset = {'id': args.dataset_id, 'dir': args.dataset_dir, 'tip': read_json(Path(args.dataset_dir) / 'manifest.json')['tip']}
    rollbacks = [{'id': i, 'dir': d, 'tip': read_json(Path(d) / 'manifest.json')['tip']} for i, d in zip(args.rollback_id, args.rollback_dir)]
    state = {'blk': {'path': str(blk), 'manifest': str(blk) + '.chunks.json', 'lock': str(blk.parent / '.blk-append.lock'), 'tip': tip},
             'updater': {'checkpoint': str(Path(args.checkpoint)), 'tip': tip}, 'dataset': dataset, 'rollbacks': rollbacks,
             'legacyExtractDirs': [str(Path(args.checkpoint).parent)], 'run': None}
    if not (AUTO / 'config.json').exists():
        save(AUTO / 'config.json', DEFAULT_CONFIG)
    save_state(state)
    (AUTO / 'runs').mkdir(exist_ok=True)
    print(json.dumps(state, indent=2))
    return 0


def cmd_inspect(args):
    """What sync_blk_append.py expects from docker inspect, for the extraction in args.dir."""
    x = Path(args.dir)
    pid = (x / 'pid').read_text().strip() if (x / 'pid').exists() else None
    running = bool(pid) and subprocess.run(['kill', '-0', pid], stderr=subprocess.DEVNULL).returncode == 0
    rc = (x / 'rc').read_text().strip() if (x / 'rc').exists() else None
    state = {'Status': 'running' if running or rc is None else 'exited', 'Running': running, 'Restarting': False, 'Paused': False,
             'OOMKilled': False, 'Error': '', 'ExitCode': int(rc) if rc is not None else -1}
    print(json.dumps([{'Name': 'mac-extract', 'State': state}]))
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='command', required=True)
    sub.add_parser('run')
    s = sub.add_parser('status')
    s.add_argument('--reports', type=int, default=5)
    sub.add_parser('rollback')
    i = sub.add_parser('init')
    for name in ('--blk', '--checkpoint', '--dataset-id', '--dataset-dir'):
        i.add_argument(name, required=True)
    i.add_argument('--rollback-id', action='append', default=[])
    i.add_argument('--rollback-dir', action='append', default=[])
    x = sub.add_parser('inspect')
    x.add_argument('dir')
    x.add_argument('container', nargs='?')
    args = p.parse_args()
    return {'run': cmd_run, 'status': cmd_status, 'rollback': cmd_rollback, 'init': cmd_init, 'inspect': cmd_inspect}[args.command](args)


if __name__ == '__main__':
    sys.exit(main())
