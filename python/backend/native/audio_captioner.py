"""On-demand audio captions using NVIDIA Audio Flamingo Next Captioner, cached by source and execution provenance."""
from pathlib import Path
import fcntl, hashlib, json, math, os, sys, tempfile, time
from video_media import W, source_path, run, INPUT_POLICY, check_cancel

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'audio'))
from af_next import AFNextCaptioner

ROOT = Path(os.environ['VIDEO_OMNI_ROOT'])
CACHE = ROOT / 'caption-cache'
POLICY = 'af-next-30sec-v1-silence'
MODEL_SHA = 'f1a0bb8e491f95c765559b435b8d091b5ad0055a16a93898bb4f5db0ffa3fb5e'


def segments(duration, core=30, pad=0):
    return [{
        'index': i + 1,
        'core_start': i * core,
        'core_end': min(duration, i * core + core),
        'audio_start': max(0, i * core - pad),
        'audio_end': min(duration, i * core + core + pad),
    } for i in range(math.ceil(duration / core))]


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as f:
        json.dump(value, f, indent=2)
        tmp = Path(f.name)
    tmp.replace(path)


def progress(phase, **extra):
    value = {'phase': phase, 'at': time.time(), **extra}
    atomic(W / 'state/audio-progress.json', value)
    with (W / 'evidence/audio-stages.jsonl').open('a') as f:
        f.write(json.dumps(value) + '\n')
    print('[audio-caption] ' + json.dumps(value), flush=True)


def settings():
    return json.loads(os.environ['DSH_MEDIA_BACKEND_CONFIG'])


def provenance():
    return {'policy': POLICY, 'model': MODEL_SHA, **settings()}


def cache_file(manifest, part):
    payload = {'source': manifest['id'], 'track': manifest['audioStream'], 'part': part, 'provenance': provenance()}
    if 'audioWindow' in manifest:
        payload.update(audioWindow=manifest['audioWindow'], confidence_version=1)
    key = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
    return CACHE / key[:2] / (key + '.json')


def cached(manifest, part):
    f = cache_file(manifest, part)
    if not f.exists():
        return None
    try:
        r = json.loads(f.read_text())
        if ('audioWindow' not in manifest or r.get('confidence_version') == 1) and r['status'] == 'complete' and isinstance(r['caption'], str) and r['caption'].strip():
            return r
    except (ValueError, KeyError):
        pass
    return None


class Worker:
    def __init__(self):
        self.captioner = None
        self.worker_lease = None

    def start(self):
        self.worker_lease = (ROOT / 'worker.lock').open('a')
        deadline = time.monotonic() + 300
        while True:
            check_cancel()
            try:
                fcntl.flock(self.worker_lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() > deadline:
                    raise TimeoutError('Another audio captioner is still active')
                time.sleep(0.2)
        progress('loading_af_next')
        self.captioner = AFNextCaptioner(W / 'tmp')
        self.captioner.start()

    def close(self):
        if self.captioner is not None:
            self.captioner.close()
            self.captioner = None
            progress('af_next_stopped')
        if self.worker_lease:
            self.worker_lease.close()
            self.worker_lease = None

    def caption(self, wav, window_offset=0.0):
        res = self.captioner.caption(wav, window_offset=window_offset)
        return res['caption'], {'seconds': res.get('seconds')}, {'usage': {'output_tokens': res.get('output_tokens')}, 'events': res.get('events', [])}


def extract(manifest, part, wav):
    src = source_path(manifest['source'])
    start = part['audio_start']
    span = part['audio_end'] - start
    run([
        'ffmpeg', '-nostdin', '-v', 'error', '-y', *manifest.get('inputPolicy', INPUT_POLICY),
        '-ss', str(start), '-i', str(src), '-t', str(span),
        '-map', f"0:{manifest['audioStream']}", '-vn',
        '-af', 'aresample=async=1:first_pts=0,apad', '-ac', '1', '-ar', '16000', str(wav),
    ])


def caption_all(manifests):
    tasks = [(m, s) for m in manifests if m['audioStream'] is not None for s in segments(m['duration'], **m.get('audioWindow', {}))]
    missing = [(m, s) for m, s in tasks if cached(m, s) is None]
    progress('audio_cache_check', segments=len(tasks), missing=len(missing))
    if not missing:
        return
    worker = Worker()
    try:
        worker.start()
        for i, (m, s) in enumerate(missing, 1):
            check_cancel()
            progress('captioning', chunk=i, chunks=len(missing), **s)
            start = time.monotonic()
            with tempfile.TemporaryDirectory(prefix='af-next-audio-', dir=W / 'tmp') as d:
                wav = Path(d) / 'audio.wav'
                extract(m, s, wav)
                text, timings, usage = worker.caption(wav, window_offset=s['audio_start'])
            atomic(cache_file(m, s), {
                **s, 'source': m['id'], 'status': 'complete', 'caption': text,
                'events': usage.get('events', []),
                'seconds': time.monotonic() - start,
                'timings': timings, 'usage': usage.get('usage'),
                'confidence_version': 1, 'provenance': provenance(),
            })
    finally:
        worker.close()


def captions_for(manifest, start, end):
    return [
        r for s in segments(manifest['duration'], **manifest.get('audioWindow', {}))
        if s['audio_start'] < end and s['audio_end'] > start
        for r in [cached(manifest, s)] if r is not None
    ]
