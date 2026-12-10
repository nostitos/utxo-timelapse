#!/usr/bin/env python3
"""Cloud update of the 3D landscape, run on the Umbrel node (docs/landscape-auto-update.md).

The node's container utxo-landscape-auto runs 'serve'. At each scheduled time it extracts the new
blocks from the node's Bitcoin Core into the node's BLK, builds only the new chunks and snapshots on
top of the published dataset (landscape_build -base), checks them (landscape_verify_delta, the tip
hash and the block subsidy), uploads them to R2 and names the dataset in landscape/current.json,
which the landscape Worker reads within a minute. No deploy and no full rebuild.

  serve      run at each scheduled time (the container's command)
  run        one update now
  status     the unfinished run and the last reports
  rollback   name the previous dataset in landscape/current.json again, abandoning an unfinished run
  inspect    docker-inspect stand-in for the Mac's sync_blk_append.py: is the updater idle?

Each stage is recorded in its run's run.json. A failed gate stops the run before anything is
published and is reported; the next run resumes it. The 2D explorer and the owner data are untouched.
"""
import argparse
import contextlib
import datetime
import fcntl
import hashlib
import http.client
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

APP = Path(__file__).resolve().parents[1]
SCRIPTS = APP / 'scripts'
WORK = Path(os.environ.get('LANDSCAPE_NODE_DIR', '/work'))
GiB = 1 << 30
BUCKET = 'utxo-video'
POINTER_KEY = 'landscape/current.json'
POINTER_FORMAT = 'utxo-landscape-current-1'
STAGES = ('extract', 'build', 'check', 'publish', 'release')
USER_AGENT = 'utxo-landscape-auto-update/1'
DEFAULTS = {
    'blk': str(WORK / 'data/changes.blk1'),
    'checkpoint': str(WORK / 'data/checkpoint_v3.utxo'),
    'rest': 'http://127.0.0.1:8332',
    'buv': 'buv',
    'confirmations': 6,
    'minBlocks': 100,
    # UTC: Monday and Thursday at 10:00, 05:00 in Toronto (06:00 in summer).
    'schedule': {'weekdays': [0, 3], 'hour': 10, 'minute': 0},
    # The updater holds 9 to 14 GiB on the Mac, mostly the checkpoint, and reached 18.6 GB on the node
    # (December 5, glibc). Below this much available memory, these containers are stopped for the
    # extraction (their order is the order of stopping) and started again right after it.
    'memoryGiB': 17,
    'pauseContainers': ['mempool_api_1', 'fulcrum_fulcrum_1'],
    'stopTimeoutSeconds': 600,
    'minFreeGiB': 20,
    'liveHosts': ['https://bitcoinlandscape.com', 'https://www.bitcoinlandscape.com',
                  'https://3d.bitcointimelapse.com', 'https://utxo-landscape.nostisos.workers.dev'],
    'liveWaitSeconds': 300,
    'pointerRetained': 12,
}
# The extraction settings of the November 2026 updates; utxo_to_change reads only the chain and file fields.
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
    path = Path(path)
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_text(json.dumps(value, indent=2) + '\n')
    os.replace(tmp, path)


def settings():
    return {**DEFAULTS, **(read_json(WORK / 'config.json') if (WORK / 'config.json').exists() else {})}


def subsidy(height):
    halvings = height // 210000
    return (50 * 100_000_000) >> halvings if halvings < 64 else 0


def tip_sats(manifest):
    t = manifest['tipTotals']
    return t['satsSmall'] + t['satsLarge']


def checkpoint_header(path):
    """(tip, BLK size, last record offset, block hash) of a UTX3 updater checkpoint."""
    with open(path, 'rb') as f:
        header = f.read(56)
    require(len(header) == 56, 'updater state', f'{path} is too short for a UTX3 header')
    magic, tip, size, offset, blockhash = struct.unpack('<4sIQQ32s', header)
    require(magic == b'UTX3' and offset < size, 'updater state', f'{path} is not a UTX3 checkpoint')
    return tip, size, offset, blockhash.hex()


def fetch(url, timeout=60):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': USER_AGENT, 'Cache-Control': 'no-cache'}),
                                timeout=timeout) as r:
        return r.read()


def human(seconds):
    m = round(seconds / 60)
    return f'{m // 60} h {m % 60:02d} min' if m >= 60 else f'{m} min'


# ---- the node ---------------------------------------------------------------------------------

def rest(cfg, path):
    return json.loads(fetch(cfg['rest'] + path, timeout=30))


def blockhash(cfg, height):
    return rest(cfg, f'/rest/blockhashbyheight/{height}.json')['blockhash']


def target(cfg):
    """(last block to extract, node tip): the tip less the confirmations."""
    try:
        info = rest(cfg, '/rest/chaininfo.json')
    except OSError as e:
        raise Gate('node', f'Bitcoin Core REST at {cfg["rest"]} does not answer: {e}')
    require(info['blocks'] == info['headers'] and not info.get('initialblockdownload'), 'node',
            f'Bitcoin Core is not synced (blocks {info["blocks"]}, headers {info["headers"]})')
    return info['blocks'] - cfg['confirmations'], info['blocks']


def available_memory():
    for line in Path('/proc/meminfo').read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) * 1024
    raise Gate('memory', '/proc/meminfo has no MemAvailable')


class Docker:
    """The Docker Engine API on the host's socket, mounted into the container."""

    def __init__(self, path='/var/run/docker.sock'):
        self.path = path

    def call(self, method, url, timeout=900):
        conn = http.client.HTTPConnection('docker', timeout=timeout)
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect(self.path)
        conn.sock = sock
        try:
            conn.request(method, url)
            r = conn.getresponse()
            return r.status, r.read()
        finally:
            conn.close()

    def running(self, name):
        status, body = self.call('GET', f'/containers/{name}/json')
        return status == 200 and json.loads(body)['State']['Running']

    def stop(self, name, timeout):
        status, body = self.call('POST', f'/containers/{name}/stop?t={timeout}', timeout=timeout + 60)
        require(status in (204, 304), 'memory', f'stopping {name}: HTTP {status} {body[:200]!r}')

    def start(self, name):
        status, body = self.call('POST', f'/containers/{name}/start')
        require(status in (204, 304), 'memory', f'starting {name}: HTTP {status} {body[:200]!r}')


PAUSED = WORK / 'paused-containers.json'


def restart_paused(docker=None):
    """Start the containers a run stopped for memory (also after a crash or a reboot)."""
    if not PAUSED.exists():
        return []
    docker = docker or Docker()
    names = read_json(PAUSED)
    for name in names:
        docker.start(name)
    PAUSED.unlink()
    return names


@contextlib.contextmanager
def memory_for_updater(cfg, run):
    docker = Docker()
    paused = []
    try:
        for name in cfg['pauseContainers']:
            if available_memory() >= cfg['memoryGiB'] * GiB:
                break
            if docker.running(name):
                paused.append(name)
                save(PAUSED, paused)
                docker.stop(name, cfg['stopTimeoutSeconds'])
                run.event('paused', container=name, availableGiB=round(available_memory() / GiB, 1))
        avail = available_memory()
        require(avail >= cfg['memoryGiB'] * GiB, 'memory', f'{avail / GiB:.1f} GiB available after stopping {paused or "nothing"}, '
                f'the updater needs {cfg["memoryGiB"]} GiB')
        yield paused
    finally:
        if paused:
            restart_paused(docker)
            run.event('restarted', containers=paused)


@contextlib.contextmanager
def blk_lock(cfg):
    """The node BLK's writer lock, which the Mac's sync_blk_append.py also takes."""
    with open(Path(cfg['blk']).parent / '.extract.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


# ---- R2 ---------------------------------------------------------------------------------------

def r2():
    import boto3
    from botocore.config import Config
    sys.path.insert(0, str(SCRIPTS))
    from r2_config import ENDPOINT, load_credentials
    key, secret = load_credentials(Path.home() / '.config/utxo-r2/credentials')
    return boto3.client('s3', endpoint_url=ENDPOINT, aws_access_key_id=key, aws_secret_access_key=secret, region_name='auto',
                        config=Config(retries={'max_attempts': 8, 'mode': 'adaptive'}))


def read_pointer(s3):
    try:
        return json.loads(s3.get_object(Bucket=BUCKET, Key=POINTER_KEY)['Body'].read())
    except s3.exceptions.NoSuchKey:
        return None


def write_pointer(cfg, dataset, previous_id):
    """Name dataset in landscape/current.json; previous_id joins the retained ids."""
    s3 = r2()
    old = read_pointer(s3)
    retained = [previous_id] + (old['retainedDatasetIds'] if old else [])
    retained = [i for i in dict.fromkeys(retained) if i != dataset['id']][:cfg['pointerRetained']]
    pointer = {'format': POINTER_FORMAT, 'serial': (old['serial'] if old else 0) + 1, 'updatedUtc': now_utc(),
               'dataset': {'id': dataset['id'], 'tip': dataset['tip']}, 'retainedDatasetIds': retained}
    s3.put_object(Bucket=BUCKET, Key=POINTER_KEY, Body=json.dumps(pointer, indent=2).encode() + b'\n',
                  ContentType='application/json', CacheControl='no-store')
    return pointer


def live_check(cfg, dataset_id, manifest_bytes):
    """Every hostname names the dataset, and its manifest online equals manifest_bytes."""
    deadline = time.monotonic() + cfg['liveWaitSeconds']
    waiting = list(cfg['liveHosts'])
    while waiting and time.monotonic() < deadline:
        for host in list(waiting):
            with contextlib.suppress(Exception):
                if json.loads(fetch(host + '/dataset/index.json', timeout=20))['current']['id'] == dataset_id:
                    waiting.remove(host)
        if waiting:
            time.sleep(10)
    require(not waiting, 'live', f'after {cfg["liveWaitSeconds"]} s these hosts do not name {dataset_id}: {", ".join(waiting)}')
    # Workers that still hold the previous pointer can answer 404 for up to a minute (src/data.js): retry.
    deadline = max(deadline, time.monotonic() + 90)
    while True:
        try:
            online = fetch(cfg['liveHosts'][0] + f'/dataset/{dataset_id}/manifest.json')
            break
        except (urllib.error.URLError, OSError) as e:
            require(time.monotonic() < deadline, 'live', f'{dataset_id}/manifest.json does not load: {e}')
            time.sleep(10)
    require(hashlib.sha256(online).digest() == hashlib.sha256(manifest_bytes).digest(), 'live', 'the manifest online differs from the local one')


# ---- runs -------------------------------------------------------------------------------------

class Run:
    def __init__(self, path):
        self.dir = Path(path)
        self.record = read_json(self.dir / 'run.json')

    @classmethod
    def create(cls):
        name = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S')
        d = WORK / 'runs' / name
        d.mkdir(parents=True)
        save(d / 'run.json', {'name': name, 'started': now_utc(), 'stages': {}})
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

    def event(self, name, **fields):
        with (self.dir / 'timings.jsonl').open('a') as f:
            f.write(json.dumps({'at': now_utc(), 'event': name, **fields}) + '\n')

    def command(self, name, argv, check=True):
        """Run argv with its output in <name>.log; returns (exit code, log path)."""
        log = self.dir / (name + '.log')
        if log.exists():
            log.rename(self.dir / f'{name}.{int(time.time())}.log')
        start = time.monotonic()
        with log.open('xb') as f:
            rc = subprocess.run(argv, cwd=self.dir, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT).returncode
        self.event(name, rc=rc, seconds=round(time.monotonic() - start, 1))
        if check:
            require(rc == 0, name, f'exit code {rc}; see {log}')
        return rc, log


UPDATER = WORK / 'data/updater.json'


def stage_extract(cfg, run):
    """Extract the new blocks into the node's BLK, in place, up to the tip less the confirmations."""
    tip, size, _, hash_ = checkpoint_header(cfg['checkpoint'])
    goal, node_tip = target(cfg)
    if tip < goal:
        blk = Path(cfg['blk'])
        require(blk.stat().st_size >= size, 'updater state', f'the BLK has {blk.stat().st_size} bytes, its checkpoint records {size}')
        require(blockhash(cfg, tip) == hash_, 'reorg',
                f'block {tip} of the updater checkpoint left the node\'s best chain; the BLK needs a rebuild from an earlier checkpoint')
        extract_cfg = run.dir / 'extract.json'
        save(extract_cfg, {**EXTRACT_CONFIG, 'bitcoinRpcUrl': cfg['rest'], 'blkFile': cfg['blk'], 'checkpointFile': cfg['checkpoint'],
                           'utxoToChangeEndHeight': goal})
        log = run.dir / 'extract.log'
        with blk_lock(cfg), memory_for_updater(cfg, run) as paused:
            start = time.monotonic()
            peak = 0
            with log.open('ab') as f:
                # Two malloc arenas instead of eight per core: the 12 fetch threads otherwise leave
                # gigabytes of freed, unreturned memory beside the checkpoint's map.
                proc = subprocess.Popen([cfg['buv'], '-ns', '-tc=utxo_to_change', '-cfg=' + str(extract_cfg)], cwd=run.dir,
                                        stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT,
                                        env={**os.environ, 'MALLOC_ARENA_MAX': '2'})
                save(UPDATER, {'running': True, 'pid': proc.pid, 'run': run.record['name']})
                while proc.poll() is None:
                    with contextlib.suppress(OSError, ValueError):
                        for line in Path(f'/proc/{proc.pid}/status').read_text().splitlines():
                            if line.startswith('VmHWM:'):
                                peak = max(peak, int(line.split()[1]) * 1024)
                    time.sleep(5)
            save(UPDATER, {'running': False, 'exitCode': proc.returncode, 'run': run.record['name'], 'at': now_utc()})
            seconds = time.monotonic() - start
        run.event('extract', rc=proc.returncode, seconds=round(seconds), peakGiB=round(peak / GiB, 2), paused=paused)
        require(proc.returncode == 0, 'updater', f'utxo_to_change exited {proc.returncode}; see {log}')
    else:
        seconds, peak = 0, 0
    new_tip, new_size, _, new_hash = checkpoint_header(cfg['checkpoint'])
    require(new_tip >= goal, 'updater', f'the checkpoint is at block {new_tip}, expected {goal}')
    require(new_size == Path(cfg['blk']).stat().st_size, 'BLK size',
            f'the BLK has {Path(cfg["blk"]).stat().st_size} bytes, its checkpoint records {new_size}')
    node_hash = blockhash(cfg, new_tip)
    require(node_hash == new_hash, 'tip hash', f'block {new_tip}: updater {new_hash}, node {node_hash}')
    return {'from': tip, 'tip': new_tip, 'hash': new_hash, 'seconds': round(seconds), 'peakGiB': round(peak / GiB, 2)}


def published(cfg):
    """{id, tip} of the dataset the site serves now."""
    current = json.loads(fetch(cfg['liveHosts'][0] + '/dataset/index.json'))['current']
    return {'id': current['id'], 'tip': current['tip']}


def ensure_base(cfg, dataset):
    """The base's metadata and tip snapshot, under datasets/<id>: a previous run's output, or downloaded."""
    d = WORK / 'datasets' / dataset['id']
    if (d / 'manifest.json').exists():
        tip_file = read_json(d / 'manifest.json')['snapshots'][-1]['file']
        require((d / tip_file).exists(), 'base', f'{d} lacks its tip snapshot {tip_file}')
        return d
    tmp = WORK / 'datasets' / (dataset['id'] + '.download')
    shutil.rmtree(tmp, ignore_errors=True)
    (tmp / 'snapshots').mkdir(parents=True)
    url = cfg['liveHosts'][0] + f'/dataset/{dataset["id"]}/'
    for name in ('manifest.json', 'chunks.json', 'rows.bin', 'blocktimes.bin'):
        (tmp / name).write_bytes(fetch(url + name, timeout=300))
    tip = read_json(tmp / 'manifest.json')['snapshots'][-1]
    body = fetch(url + tip['file'], timeout=900)
    require(hashlib.sha256(body).hexdigest() == tip['sha256'], 'base', f'{tip["file"]} of {dataset["id"]} does not match its manifest')
    (tmp / tip['file']).write_bytes(body)
    os.replace(tmp, d)
    return d


def explorer_config(cfg, run):
    """configs/buv_explorer.json (the film axis) reading the node's BLK."""
    c = read_json(APP / 'configs/buv_explorer.json')
    c['blkFile'] = cfg['blk']
    path = run.dir / 'landscape.json'
    save(path, c)
    return str(path)


def stage_build(cfg, run):
    tip = run.record['stages']['extract']['tip']
    base = published(cfg)
    require(tip > base['tip'], 'build', f'the BLK ({tip}) is not past the published dataset ({base["tip"]})')
    base_dir = ensure_base(cfg, base)
    new_id = f'd{tip}-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d')
    out = WORK / 'datasets' / new_id
    if out.exists():
        n = 1
        while out.with_name(f'{new_id}.partial-{n}').exists():
            n += 1
        out.rename(out.with_name(f'{new_id}.partial-{n}'))  # an interrupted build; landscape_build needs an empty folder
    run.command('landscape_build', [cfg['buv'], '-ns', '-tc=landscape_build', '-cfg=' + explorer_config(cfg, run),
                                    '-base=' + str(base_dir), '-outDir=' + str(out), f'-end={tip}'])
    m = read_json(out / 'manifest.json')
    require(m['tip'] == tip, 'build', f'the manifest names tip {m["tip"]}, expected {tip}')
    return {'id': new_id, 'dir': str(out), 'tip': tip, 'base': base['id'], 'baseDir': str(base_dir), 'baseTip': base['tip'],
            'newChunks': m['build']['newChunks'], 'newSnapshots': m['build']['newSnapshots'],
            'newBytes': m['build']['newChunkBytes'] + m['build']['newSnapshotBytes']}


def stage_check(cfg, run):
    b = run.record['stages']['build']
    rc, log = run.command('landscape_verify_delta', [cfg['buv'], '-ns', '-tc=landscape_verify_delta', '-cfg=' + explorer_config(cfg, run),
                                                     '-base=' + b['baseDir'], '-data=' + b['dir']], check=False)
    text = log.read_text(errors='replace')
    require(rc == 0 and 'RESULT: PASS' in text, 'landscape_verify_delta', f'no RESULT: PASS (exit code {rc}); see {log}')
    new, old = read_json(Path(b['dir']) / 'manifest.json'), read_json(Path(b['baseDir']) / 'manifest.json')
    node_hash = blockhash(cfg, new['tip'])
    require(new['tipHash'] == node_hash, 'tip hash', f'block {new["tip"]}: dataset {new["tipHash"]}, node {node_hash}')
    expected = sum(subsidy(h) for h in range(old['tip'] + 1, new['tip'] + 1))
    grew = tip_sats(new) - tip_sats(old)
    require(grew == expected, 'tip totals', f'{old["tip"]} -> {new["tip"]}: the set grew by {grew} sat, the subsidy is {expected} sat')
    t = new['tipTotals']
    return {'grewSat': grew, 'outputs': t['countSmall'] + t['countLarge'], 'btc': tip_sats(new) / 1e8}


def md5(path):
    h = hashlib.md5()
    with open(path, 'rb') as f:
        while block := f.read(8 << 20):
            h.update(block)
    return h.hexdigest()


def stage_publish(cfg, run):
    """Upload the new files, which the publisher checks against R2, then the manifest last."""
    b = run.record['stages']['build']
    prefix = 'landscape/' + b['id']
    publish = [sys.executable, str(SCRIPTS / 'landscape_r2_publish.py'), b['dir'], '--prefix', prefix, '--workers', '16']
    _, body_log = run.command('r2_publish_body', publish + ['--no-manifest'])
    run.command('r2_publish_manifest', publish)
    s3 = r2()
    for name in ('manifest.json', 'chunks.json', 'rows.bin', 'blocktimes.bin', 'blocktimes-delta.bin'):
        head = s3.head_object(Bucket=BUCKET, Key=f'{prefix}/{name}')
        local = Path(b['dir']) / name
        require(head['ContentLength'] == local.stat().st_size and head['ETag'].strip('"') == md5(local), 'r2 check',
                f'{prefix}/{name} in R2 differs from the local file')
    summary = json.loads(body_log.read_text().strip().splitlines()[-1])
    return {'prefix': prefix, 'uploaded': summary.get('put'), 'shared': summary.get('shared')}


def stage_release(cfg, run):
    b = run.record['stages']['build']
    current = published(cfg)
    if current['id'] != b['id']:
        require(current['id'] == b['base'], 'release', f'the site now serves {current["id"]}, not this run\'s base {b["base"]}')
        pointer = write_pointer(cfg, b, b['base'])
        run.event('pointer', serial=pointer['serial'])
    live_check(cfg, b['id'], (Path(b['dir']) / 'manifest.json').read_bytes())
    return {'id': b['id'], 'tip': b['tip']}


STAGE_FUNCTIONS = {name: globals()['stage_' + name] for name in STAGES}


# ---- reports ----------------------------------------------------------------------------------

def report(entry):
    entry = {'at': now_utc(), **entry}
    with (WORK / 'reports.jsonl').open('a') as f:
        f.write(json.dumps(entry) + '\n')
    print(entry['summary'], flush=True)


def release_summary(run):
    s = run.record['stages']
    b, c = s['build'], s['check']
    took = (datetime.datetime.now(datetime.timezone.utc) - datetime.datetime.fromisoformat(run.record['started'])).total_seconds()
    return (f'3D landscape live at block {b["tip"]:,} (+{b["tip"] - b["baseTip"]:,} blocks), dataset {b["id"]}: '
            f'{b["newChunks"] + b["newSnapshots"]} new files ({b["newBytes"] / 1e6:.0f} MB), {c["btc"]:,.2f} BTC in {c["outputs"]:,} outputs; '
            f'run took {human(took)}.')


# ---- commands ---------------------------------------------------------------------------------

def preflight(cfg):
    """None when a new run should start, else why not (quietly)."""
    if (WORK / 'paused').exists():
        return 'paused (remove ' + str(WORK / 'paused') + ' to resume)'
    goal, node_tip = target(cfg)
    tip = checkpoint_header(cfg['checkpoint'])[0]
    if goal - tip < cfg['minBlocks']:
        return f'only {goal - tip} new blocks (node at {node_tip}, BLK at {tip})'
    free = shutil.disk_usage(WORK).free
    require(free >= cfg['minFreeGiB'] * GiB, 'disk', f'{free / GiB:.0f} GiB free, the run needs {cfg["minFreeGiB"]} GiB')
    return None


def run_once():
    cfg = settings()
    with open(WORK / 'run.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('another run holds ' + str(WORK / 'run.lock'))
            return 0
        state = read_json(WORK / 'state.json') if (WORK / 'state.json').exists() else {'run': None}
        run = None
        try:
            if state.get('run'):
                if (WORK / 'paused').exists():
                    print('paused')
                    return 0
                run = Run(WORK / 'runs' / state['run'])
            else:
                why = preflight(cfg)
                if why:
                    save(WORK / 'last-check.json', {'at': now_utc(), 'why': why})
                    print('no run: ' + why)
                    return 0
                run = Run.create()
                save(WORK / 'state.json', {'run': run.record['name']})
            for stage in STAGES:
                if run.done(stage):
                    continue
                print(f'{now_utc()} {stage}', flush=True)
                run.event(stage + '_start')
                run.mark(stage, STAGE_FUNCTIONS[stage](cfg, run))
            run.record['finished'] = now_utc()
            save(run.dir / 'run.json', run.record)
            save(WORK / 'state.json', {'run': None})
            report({'status': 'released', 'run': run.record['name'], 'summary': release_summary(run)})
            return 0
        except Exception as e:
            gate, detail = (e.gate, e.detail) if isinstance(e, Gate) else ('error', f'{type(e).__name__}: {e}')
            if run:
                run.fail(gate, detail)
            serving = None
            with contextlib.suppress(Exception):
                serving = published(cfg)['id']
            report({'status': 'failed', 'run': run.record['name'] if run else None, 'gate': gate, 'detail': detail,
                    'summary': f'3D update stopped at the {gate} gate: {detail} The site still serves {serving}.'})
            return 1


def next_time(schedule, now):
    for days in range(8):
        day = (now + datetime.timedelta(days=days)).date()
        at = datetime.datetime(day.year, day.month, day.day, schedule['hour'], schedule['minute'], tzinfo=datetime.timezone.utc)
        if day.weekday() in schedule['weekdays'] and at > now:
            return at
    raise ValueError('the schedule names no weekday')


def cmd_serve(args):
    restarted = restart_paused()
    if restarted:
        print(f'{now_utc()} started {restarted} again, which an interrupted run had stopped', flush=True)
    while True:
        at = next_time(settings()['schedule'], datetime.datetime.now(datetime.timezone.utc))
        print(f'{now_utc()} next run at {at.isoformat()}', flush=True)
        while (left := (at - datetime.datetime.now(datetime.timezone.utc)).total_seconds()) > 0:
            time.sleep(min(left, 600))
        with contextlib.suppress(Exception):
            run_once()


def cmd_run(args):
    return run_once()


def cmd_status(args):
    state = read_json(WORK / 'state.json') if (WORK / 'state.json').exists() else {}
    print(json.dumps({'state': state, 'checkpointTip': checkpoint_header(settings()['checkpoint'])[0],
                      'lastCheck': read_json(WORK / 'last-check.json') if (WORK / 'last-check.json').exists() else None}, indent=2))
    if state.get('run'):
        print(json.dumps(Run(WORK / 'runs' / state['run']).record, indent=2))
    if (WORK / 'reports.jsonl').exists():
        for line in (WORK / 'reports.jsonl').read_text().splitlines()[-args.reports:]:
            r = json.loads(line)
            print(r['at'], r['summary'])
    return 0


def cmd_rollback(args):
    """The previous dataset again. An unfinished run is abandoned: resumed, its release stage would see
    its base served and name its own dataset again. Refused while a run holds run.lock."""
    cfg = settings()
    with open(WORK / 'run.lock', 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('a run is in progress (it holds ' + str(WORK / 'run.lock') + '); roll back after it ends')
            return 1
        s3 = r2()
        pointer = read_pointer(s3)
        require(pointer and pointer['retainedDatasetIds'], 'rollback', 'landscape/current.json names no earlier dataset')
        back = pointer['retainedDatasetIds'][0]
        manifest = fetch(cfg['liveHosts'][0] + f'/dataset/{back}/manifest.json')
        dataset = {'id': back, 'tip': json.loads(manifest)['tip']}
        new = write_pointer(cfg, dataset, pointer['dataset']['id'])
        abandoned = (read_json(WORK / 'state.json') if (WORK / 'state.json').exists() else {}).get('run')
        if abandoned:
            Run(WORK / 'runs' / abandoned).fail('rollback', f'abandoned when the site was rolled back to {back}')
            save(WORK / 'state.json', {'run': None})
        live_check(cfg, back, manifest)
    note = f'; the unfinished run {abandoned} is abandoned' if abandoned else ''
    report({'status': 'rolled back', 'summary': f'3D landscape rolled back by hand to {back} (pointer {new["serial"]}){note}.'})
    return 0


def cmd_inspect(args):
    """What sync_blk_append.py expects from docker inspect: the updater as one exited container."""
    u = read_json(UPDATER) if UPDATER.exists() else {'running': False, 'exitCode': 0}
    state = {'Status': 'running' if u['running'] else 'exited', 'Running': u['running'], 'Restarting': False, 'Paused': False,
             'OOMKilled': False, 'Error': '', 'ExitCode': -1 if u['running'] else u['exitCode']}
    print(json.dumps([{'Name': 'utxo-landscape-auto', 'State': state}]))
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='command', required=True)
    sub.add_parser('serve')
    sub.add_parser('run')
    s = sub.add_parser('status')
    s.add_argument('--reports', type=int, default=5)
    sub.add_parser('rollback')
    i = sub.add_parser('inspect')
    i.add_argument('container', nargs='?')
    args = p.parse_args()
    return {'serve': cmd_serve, 'run': cmd_run, 'status': cmd_status, 'rollback': cmd_rollback, 'inspect': cmd_inspect}[args.command](args)


if __name__ == '__main__':
    sys.exit(main())
