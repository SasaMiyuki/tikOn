import base64
import binascii
import io
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import webbrowser
from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image, ImageOps, UnidentifiedImageError

import audio_jobs
import clips_store
import model_downloads
import story_work
import video_local
import video_proxy
from comfy_image import ComfyRenderer, missing_files
from workbench_config import DATA_DIR, SETTINGS


ROOT = Path(__file__).resolve().parent
JOBS = DATA_DIR / 'renders'
BATCHES = DATA_DIR / 'batches'
PRESETS = DATA_DIR / 'batch-prompts.json'
GROUPS = DATA_DIR / 'prompt-groups.json'
HIDDEN_PROMPTS = DATA_DIR / 'hidden-prompt-history.json'
GALLERY_PINS = DATA_DIR / 'gallery-pins.json'
PORT = 8765
HOSTS = {f'127.0.0.1:{PORT}', f'localhost:{PORT}'}
LOCK = threading.Lock()
ACTIVE_JOB = None
SHUTTING_DOWN = threading.Event()
MAX_IMAGE_BYTES = 16 * 1024 * 1024
MAX_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024
MAX_PAYLOAD_BYTES = 44 * 1024 * 1024
MAX_STORY_PAYLOAD_BYTES = MAX_PAYLOAD_BYTES + 4 * story_work.MAX_MUSIC_BYTES // 3
IMAGE_MODELS = {profile: SETTINGS[profile]['label'] for profile in ('flux', 'krea2', 'zimage')}
IMAGE_MODELS['krea2-zimage'] = f"{IMAGE_MODELS['krea2']} → {IMAGE_MODELS['zimage']}"
STORY_IMAGE_MODELS = {'flux': IMAGE_MODELS['flux'], 'zimage': IMAGE_MODELS['zimage']}


def shutdown_after_jobs(server):
    while True:
        with LOCK, audio_jobs.LOCK:
            if ACTIVE_JOB is None and audio_jobs.ACTIVE is None:
                break
        time.sleep(0.25)
    server.shutdown()


def decode_image(raw, max_size):
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValueError('单张图片最大支持 16 MB')
    with Image.open(io.BytesIO(raw), formats=['PNG', 'JPEG', 'WEBP']) as original:
        if original.width * original.height > 36_000_000:
            raise ValueError('图片像素太多，请先缩小再上传')
        reference = ImageOps.exif_transpose(original).convert('RGB')
        reference.thumbnail((max_size, max_size))
    return reference


def save_status(directory, status):
    temporary = directory / 'status.tmp'
    temporary.write_text(json.dumps(status, ensure_ascii=False), encoding='utf-8')
    temporary.replace(directory / 'status.json')


def render_comfy(renderer, directory, status, inputs, save_progress):
    model = status['model']
    start = time.monotonic()
    result = directory / 'result.png'
    source = inputs / 'reference.png' if status['reference_count'] else None
    if model == 'krea2-zimage':
        status['stage'] = 'Krea 2 出底图'
        save_progress()
        source = directory / 'stage1.png'
        dimensions = (status['width'], status['height']) if 'width' in status else None
        renderer.render('krea2', status['prompt'], status['seed'], status['size'], source, dimensions=dimensions)
        status['has_stage1'] = True
        renderer.request('/free', {'unload_models': True, 'free_memory': True})
    status['stage'] = 'Krea 2 出图' if model == 'krea2' else ('Z-Image 重绘' if source else 'Z-Image 出图')
    save_progress()
    renderer.render('krea2' if model == 'krea2' else 'zimage', status['prompt'],
                    status['seed'], status['size'], result, source, status.get('strength', 1.0))
    status['duration_seconds'] = round(time.monotonic() - start, 1)


def render_image(directory, status, inputs, renderer=None, notify=None):
    def save_progress():
        save_status(directory, status)
        if notify:
            notify()

    try:
        if renderer:
            log_offset = renderer.log.stat().st_size
            try:
                render_comfy(renderer, directory, status, inputs, save_progress)
            finally:
                with renderer.log.open('rb') as log:
                    log.seek(log_offset)
                    (directory / 'run.log').write_bytes(log.read())
        else:
            env = dict(os.environ, HF_HUB_OFFLINE='1', PYTHONUTF8='1', WORKBENCH_DATA_DIR=str(DATA_DIR))
            command = [sys.executable, str(ROOT / 'work' / 'run-flux-edit.py'),
                       str(inputs / 'reference.png'), str(directory / 'result.png'), status.get('model_prompt', status['prompt']),
                       '--size', str(status['size']), '--seed', str(status['seed'])]
            for number in range(2, status['reference_count'] + 1):
                command.extend(['--reference', str(inputs / f'reference-{number}.png')])
            run = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True,
                                 encoding='utf-8', errors='replace', timeout=800,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
            (directory / 'run.log').write_text(f'{run.stdout}\n{run.stderr}', encoding='utf-8')
            if run.returncode or not (directory / 'result.png').is_file():
                raise RuntimeError('生成未完成。可以先降低尺寸或关闭占用显存的应用，再重试。详细报错在日志中。')
            status['metrics'] = run.stdout.strip().splitlines()[-1] if run.stdout.strip() else ''
        with Image.open(directory / 'result.png') as generated:
            status['dimensions'] = f'{generated.width} × {generated.height}'
        status['state'] = 'done'
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        status.update(state='error', message=str(error))
    finally:
        status.pop('stage', None)
        save_progress()


def generate(directory, status, inputs=None):
    global ACTIVE_JOB
    try:
        mode = status['model']
        with (ComfyRenderer(mode) if mode != 'flux' else nullcontext()) as renderer:
            if inputs is None:
                render_image(directory, status, directory, renderer)
                return
            for job in status['items']:
                job['state'] = 'running'
                save_status(directory, status)
                job_directory = JOBS / job['id']
                job_inputs = job_directory if status['mode'] == 'multi-image' else inputs
                render_image(job_directory, job, job_inputs, renderer, lambda: save_status(directory, status))
            status['state'] = 'done'
    except (OSError, RuntimeError) as error:
        status.update(state='error', message=str(error))
    finally:
        try:
            save_status(directory, status)
        finally:
            with LOCK:
                ACTIVE_JOB = None


def render_story_image(story, output, inputs, prompt, seed):
    model = story.get('image_model', 'flux')
    job = make_job(story['id'], prompt, seed, story['size'], 1, model, 0.35)
    with (ComfyRenderer(model) if model != 'flux' else nullcontext()) as renderer:
        render_image(output, job, inputs, renderer)
    if job['state'] != 'done':
        raise RuntimeError(job['message'])


def finish_story_job(directory, status):
    global ACTIVE_JOB
    try:
        save_status(directory, status)
    finally:
        with LOCK, audio_jobs.LOCK:
            ACTIVE_JOB = None
            audio_jobs.ACTIVE = None


def generate_story(directory, status):
    def render_page(page_dir, prompt):
        render_story_image(status, page_dir, page_dir, prompt, secrets.randbits(32))

    try:
        story_work.produce(directory, status, render_page, save_status)
        status['state'] = 'done'
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError) as error:
        status.update(state='error', message=str(error))
    finally:
        finish_story_job(directory, status)


def redo_story_images(directory, status):
    retry = status['image_retry']
    try:
        for item in retry['items']:
            item['state'] = 'running'
            save_status(directory, status)
            number = item['page']
            page = story_work.page_directory(directory, number, status['pages'][number - 1])
            try:
                with tempfile.TemporaryDirectory(prefix='image-redo-', dir=directory) as temp:
                    output = Path(temp)
                    render_story_image(status, output, page, item['prompt'], item['seed'])
                    (output / 'result.png').replace(page / f"result-{retry['id']}.png")
                item['state'] = 'ready'
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                item.update(state='error', message=str(error))
            save_status(directory, status)
        retry['state'] = 'done' if any(item['state'] == 'ready' for item in retry['items']) else 'error'
    finally:
        finish_story_job(directory, status)


def redo_story_voice(directory, status):
    retry = status['voice_retry']
    number = retry['page']
    page = status['pages'][number - 1]
    model = status.get('voice_model') or story_work.DEFAULT_VOICE_MODEL
    try:
        destination = story_work.page_voice_file(directory, number, {'slot': page.get('slot', number),
                                                                    'voice_revision': retry['id']})
        with tempfile.TemporaryDirectory(prefix='voice-redo-', dir=directory) as temp:
            output = Path(temp)
            audio_jobs.save_status(output, {'text': page['narration'], 'model': model, 'speed': 1.0})
            audio_jobs.render_voice(output, model, dict(os.environ, HF_HUB_OFFLINE='1', PYTHONUTF8='1'))
            destination.parent.mkdir(exist_ok=True)
            (output / 'result.wav').replace(destination)
        page.update(voice=True, voice_revision=retry['id'])
        status['voice_revision'] = retry['id']
        retry['state'] = 'done'
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        retry.update(state='error', message=str(error))
    finally:
        finish_story_job(directory, status)


def prompt_list(value, allow_empty=False):
    if not isinstance(value, list) or len(value) > 12 or (not value and not allow_empty):
        raise ValueError('每批可填写 1–12 条提示词')
    result = []
    for entry in value:
        title = entry.get('title', '').strip()
        prompt = entry['prompt'].strip()
        if len(title) > 60 or not 0 < len(prompt) <= 2000:
            raise ValueError('请填写每条提示词，标题最多 60 字，提示词最多 2000 字')
        result.append({'title': title, 'prompt': prompt})
    return result


def prompt_groups():
    if GROUPS.is_file():
        return json.loads(GROUPS.read_text(encoding='utf-8'))
    if PRESETS.is_file():
        legacy = json.loads(PRESETS.read_text(encoding='utf-8'))
        if legacy:
            return [{'id': 'legacy', 'name': '原提示词列表', 'prompts': legacy}]
    return []


def save_groups(groups):
    temporary = GROUPS.with_suffix('.tmp')
    temporary.write_text(json.dumps(groups, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(GROUPS)


def store_references(directory, references):
    for index, reference in enumerate(references, start=1):
        filename = 'reference.png' if index == 1 else f'reference-{index}.png'
        reference.save(directory / filename)


def make_job(job_id, prompt, seed, size, reference_count, model, strength, state='running'):
    status = {'id': job_id, 'state': state, 'prompt': prompt, 'seed': seed, 'size': size,
              'reference_count': reference_count, 'model': model, 'model_label': IMAGE_MODELS[model],
              'task': 'image-to-image' if reference_count else 'text-to-image'}
    if model == 'krea2-zimage' or (model == 'zimage' and reference_count):
        status['strength'] = strength
    if reference_count > 1:
        status['model_prompt'] = ('Image 1 (图1) is the main image to edit. Keep its subject identity '
                                  'and details unless the request changes them. The following images '
                                  'are auxiliary references. Use their relevant features as described.\n' + prompt)
    return status


def gallery_pins():
    try:
        return json.loads(GALLERY_PINS.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return []


def story_pin_time(directory):
    try:
        return (directory / '.pinned').stat().st_mtime
    except FileNotFoundError:
        return None


def gallery_batches():
    if not BATCHES.is_dir():
        return []
    files = sorted(BATCHES.glob('*/status.json'), key=lambda path: path.stat().st_mtime, reverse=True)
    batches = []
    for path in files:
        batch = json.loads(path.read_text(encoding='utf-8'))
        if batch['state'] == 'running' and ACTIVE_JOB == batch['id']:
            continue
        items = [item for item in batch['items'] if item['state'] == 'done' and (JOBS / item['id'] / 'result.png').is_file()]
        if items:
            batches.append({'id': batch['id'], 'timestamp': path.stat().st_mtime, 'items': items})
    return batches


def hidden_prompts():
    return set(json.loads(HIDDEN_PROMPTS.read_text(encoding='utf-8'))) if HIDDEN_PROMPTS.is_file() else set()


def prompt_history():
    batch_lookup = {}
    for path in BATCHES.glob('*/status.json'):
        batch = json.loads(path.read_text(encoding='utf-8'))
        if batch.get('mode') != 'single':
            batch_lookup.update({item['id']: batch['id'] for item in batch['items']})
    hidden = hidden_prompts()
    records = []
    for path in JOBS.glob('*/status.json'):
        if path.parent.name in hidden:
            continue
        record = json.loads(path.read_text(encoding='utf-8'))
        if record.get('state') != 'done' or not record.get('prompt'):
            continue
        record['batch_id'] = batch_lookup.get(record['id'])
        record['timestamp'] = path.stat().st_mtime
        record['has_image'] = (path.parent / 'result.png').is_file()
        records.append(record)
    return sorted(records, key=lambda entry: entry['timestamp'], reverse=True)


class Handler(BaseHTTPRequestHandler):
    def headers_for(self, code, media, length, filename=None):
        self.send_response(code)
        self.send_header('Content-Type', media)
        self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if filename:
            self.send_header('Content-Disposition', f'attachment; filename="{filename}"')
        self.end_headers()

    def json(self, code, data):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.headers_for(code, 'application/json; charset=utf-8', len(body))
        self.wfile.write(body)

    def file(self, path, media, download=False, filename=None):
        try:
            body = path.read_bytes()
        except (FileNotFoundError, IsADirectoryError):
            return self.json(404, {'error': '文件不存在'})
        if download and not filename:
            prefix = 'kokoro' if path.suffix == '.wav' else 'flux'
            filename = f'{prefix}-{path.parent.name}{path.suffix}'
        self.headers_for(200, media, len(body), filename if download else None)
        self.wfile.write(body)

    def story_audio(self, body, media, filename=None):
        total = len(body)
        start, end = 0, total - 1
        partial = False
        requested = self.headers.get('Range')
        if requested:
            match = re.fullmatch(r'bytes=(\d{0,16})-(\d{0,16})', requested)
            if match and any(match.groups()):
                first, last = match.groups()
                if first:
                    start = int(first)
                    if last:
                        end = min(end, int(last))
                else:
                    start = max(0, total - int(last))
                if start > end:
                    self.send_response(416)
                    self.send_header('Content-Range', f'bytes */{total}')
                    self.send_header('Content-Length', '0')
                    self.end_headers()
                    return
                partial = True
        self.send_response(206 if partial else 200)
        self.send_header('Content-Type', media)
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if partial:
            self.send_header('Content-Range', f'bytes {start}-{end}/{total}')
        if filename:
            self.send_header('Content-Disposition', f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(memoryview(body)[start:end + 1])

    def do_GET(self):
        if self.headers.get('Host') not in HOSTS:
            return self.json(403, {'error': '仅允许本机访问'})
        url = urlsplit(self.path)
        if url.path == '/runtime-guide.md':
            return self.file(ROOT / 'RUNTIME.md', 'text/plain; charset=utf-8')
        static = {'/': ('batch.html', 'text/html'), '/audio': ('audio.html', 'text/html'),
                  '/video': ('video.html', 'text/html'), '/video.js': ('video.js', 'text/javascript'),
                  '/video.css': ('video.css', 'text/css'),
                  '/clips': ('clips.html', 'text/html'), '/clips.js': ('clips.js', 'text/javascript'),
                  '/clips.css': ('clips.css', 'text/css'),
                  '/settings': ('settings.html', 'text/html'), '/settings.js': ('settings.js', 'text/javascript'),
                  '/stories': ('stories.html', 'text/html'), '/stories.js': ('stories.js', 'text/javascript'),
                  '/stories/history': ('story-history.html', 'text/html'),
                  '/story-library': ('story-history.html', 'text/html'),
                  '/story-history.js': ('story-history.js', 'text/javascript'),
                  '/stories.css': ('stories.css', 'text/css'),
                  '/watch': ('story-watch.html', 'text/html'), '/story-watch.js': ('story-watch.js', 'text/javascript'),
                  '/story-player.js': ('story-player.js', 'text/javascript'),
                  '/batch': ('batch.html', 'text/html'), '/batch.js': ('batch.js', 'text/javascript'),
                  '/groups': ('groups.html', 'text/html'), '/groups.js': ('groups.js', 'text/javascript'),
                  '/gallery': ('gallery.html', 'text/html'), '/gallery.js': ('gallery.js', 'text/javascript'),
                  '/image-detail.js': ('image-detail.js', 'text/javascript'),
                  '/history': ('history.html', 'text/html'), '/history.js': ('history.js', 'text/javascript'),
                  '/style.css': ('style.css', 'text/css'), '/app.js': ('app.js', 'text/javascript'),
                  '/audio.js': ('audio.js', 'text/javascript')}
        # Accept both /video and /video/ so navigation remains local even when
        # a reverse proxy or browser normalizes the page URL with a trailing slash.
        static_path = url.path.rstrip('/') or '/'
        if static_path in static:
            filename, media = static[static_path]
            return self.file(ROOT / filename, f'{media}; charset=utf-8')
        if url.path.startswith('/api/video/'):
            return video_proxy.proxy_request(self)
        if url.path == '/api/local-videos' or url.path.startswith('/api/local-videos/'):
            return video_local.handle_get(self)
        if url.path.startswith('/api/clips/'):
            return clips_store.handle_get(self)
        parts = url.path.strip('/').split('/')
        if url.path == '/api/model-downloads':
            return self.json(200, model_downloads.overview())
        if url.path == '/api/stories':
            records = []
            for path in story_work.STORIES.glob('*/status.json'):
                try:
                    updated_at = path.stat().st_mtime
                    record = json.loads(path.read_text(encoding='utf-8'))
                except FileNotFoundError:
                    continue
                if record['state'] == 'running' and ACTIVE_JOB != record['id']:
                    record.update(state='error', message='服务曾停止，请重新提交作品。')
                record['updated_at'] = updated_at
                record['pinned_at'] = story_pin_time(path.parent)
                records.append(record)
            return self.json(200, sorted(records, key=lambda record: record['updated_at'], reverse=True))
        if len(parts) >= 3 and parts[:2] == ['api', 'stories']:
            story_id = parts[2]
            if len(story_id) != 16 or any(char not in '0123456789abcdef' for char in story_id):
                return self.json(404, {'error': '作品不存在'})
            directory = story_work.STORIES / story_id
            if len(parts) == 3:
                try:
                    status = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
                except FileNotFoundError:
                    return self.json(404, {'error': '作品不存在'})
                if status['state'] == 'running' and ACTIVE_JOB != story_id:
                    status.update(state='error', message='服务曾停止，请重新提交作品。')
                retry = status.get('image_retry')
                if retry and retry['state'] == 'running' and ACTIVE_JOB != story_id:
                    retry.update(state='error', message='重生成中断，原图已保留。')
                voice_retry = status.get('voice_retry')
                if voice_retry and voice_retry['state'] == 'running' and ACTIVE_JOB != story_id:
                    voice_retry.update(state='error', message='旁白重生成中断，原旁白已保留。')
                return self.json(200, status)
            if len(parts) == 4:
                if parts[3] == 'voice.wav':
                    try:
                        status = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
                        if status['state'] == 'running' and ACTIVE_JOB == story_id:
                            return self.json(409, {'error': '旁白正在生成'})
                        if not any(page.get('voice') for page in status['pages']):
                            return self.json(404, {'error': '没有可播放的旁白'})
                        body = story_work.continuous_voice(directory, status['pages'])
                    except FileNotFoundError:
                        return self.json(404, {'error': '旁白文件不存在'})
                    except (OSError, ValueError):
                        return self.json(500, {'error': '无法读取旁白文件'})
                    filename = f'story-{story_id}-narration.wav' if url.query == 'download=1' else None
                    return self.story_audio(body, 'audio/wav', filename)
                name, _, extension = parts[3].partition('.')
                if name == 'music' and extension in story_work.MUSIC_FORMATS:
                    try:
                        body = (directory / parts[3]).read_bytes()
                    except FileNotFoundError:
                        return self.json(404, {'error': '配乐文件不存在'})
                    filename = f'story-{story_id}-music.{extension}' if url.query == 'download=1' else None
                    return self.story_audio(body, story_work.MUSIC_FORMATS[extension][0], filename)
            if len(parts) == 5 and parts[3] in '123456' and len(parts[3]) == 1:
                filename = parts[4]
                try:
                    status = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
                    number = int(parts[3])
                    page_data = status['pages'][number - 1]
                    page = story_work.page_directory(directory, number, page_data)
                except (FileNotFoundError, KeyError, IndexError):
                    return self.json(404, {'error': '作品页面不存在'})
                if filename in {'result.png', 'candidate.png'}:
                    try:
                        if filename == 'candidate.png':
                            retry = status['image_retry']
                            if url.query != 'v=' + retry['id'] or not any(
                                    item['page'] == number and item['state'] == 'ready' for item in retry['items']):
                                return self.json(404, {'error': '候选图不存在'})
                            revision = retry['id']
                        else:
                            revision = page_data.get('image_revision')
                        if revision and re.fullmatch(r'[0-9a-f]{16}', revision):
                            filename = f'result-{revision}.png'
                        elif filename == 'candidate.png':
                            return self.json(404, {'error': '候选图不存在'})
                    except (FileNotFoundError, KeyError, IndexError):
                        return self.json(404, {'error': '作品图片不存在'})
                if parts[4] in {'reference.png', 'result.png'}:
                    return self.file(page / filename, 'image/png', url.query == 'download=1',
                                     f'story-{story_id}-{parts[3]}-{parts[4]}')
                if parts[4] == 'candidate.png':
                    return self.file(page / filename, 'image/png')
                if parts[4] == 'voice.wav':
                    return self.file(story_work.page_voice_file(directory, number, page_data),
                                     'audio/wav', url.query == 'download=1',
                                     f'story-{story_id}-{parts[3]}-voice.wav')
            return self.json(404, {'error': '作品文件不存在'})
        if url.path == '/api/presets':
            return self.file(PRESETS, 'application/json; charset=utf-8') if PRESETS.is_file() else self.json(200, [])
        if url.path == '/api/image-models':
            return self.json(200, {model: {'label': label, 'missing': missing_files(model)}
                                   for model, label in IMAGE_MODELS.items()})
        if url.path == '/api/story-models':
            return self.json(200, {
                'image': {model: {'label': label, 'missing': missing_files(model)}
                          for model, label in STORY_IMAGE_MODELS.items()},
                'text': {model: {'label': label, 'missing': story_work.missing_text_files(model)}
                         for model, (label, _) in story_work.TEXT_MODELS.items()},
                'voice': {model: {'label': audio_jobs.MODELS[model] + (' · 日语' if model == 'kokoro' else ''),
                                  'missing': audio_jobs.missing_files(model)}
                          for model in (story_work.DEFAULT_VOICE_MODEL, 'kokoro')},
                'music': {model: {'label': label, 'missing': missing_files('story_music')}
                          for model, label in story_work.MUSIC_MODELS.items()},
            })
        if url.path == '/api/groups':
            return self.json(200, prompt_groups())
        if url.path == '/api/gallery':
            try:
                pin_ranks = {job_id: rank for rank, job_id in enumerate(gallery_pins())}
                batches = gallery_batches()
                for batch in batches:
                    for item in batch['items']:
                        item['pin_rank'] = pin_ranks.get(item['id'])
            except (OSError, ValueError):
                return self.json(500, {'error': '无法读取照片墙'})
            return self.json(200, batches)
        if url.path == '/api/prompt-history':
            return self.json(200, prompt_history())
        if len(parts) in (3, 4) and parts[:2] == ['api', 'batches']:
            batch_id = parts[2]
            if len(batch_id) != 16 or any(c not in '0123456789abcdef' for c in batch_id):
                return self.json(404, {'error': '批次不存在'})
            directory = BATCHES / batch_id
            if len(parts) == 3 and (directory / 'status.json').is_file():
                status = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
                if status['state'] == 'running' and ACTIVE_JOB != batch_id:
                    status.update(state='error', message='服务曾停止，未完成的图片需要重新提交。')
                return self.json(200, status)
            if len(parts) == 4 and parts[3] in {'reference.png', 'reference-2.png', 'reference-3.png'}:
                return self.file(directory / parts[3], 'image/png')
        if len(parts) in (3, 4) and parts[:2] == ['api', 'audio']:
            job_id = parts[2]
            if len(job_id) != 16 or any(c not in '0123456789abcdef' for c in job_id):
                return self.json(404, {'error': '任务不存在'})
            directory = audio_jobs.JOBS / job_id
            if len(parts) == 3:
                return self.file(directory / 'status.json', 'application/json; charset=utf-8')
            if parts[3] == 'result.wav':
                return self.file(directory / 'result.wav', 'audio/wav', url.query == 'download=1')
            if parts[3] == 'run.log':
                return self.file(directory / 'run.log', 'text/plain; charset=utf-8')
        if len(parts) in (3, 4) and parts[:2] == ['api', 'jobs']:
            job_id = parts[2]
            if len(job_id) != 16 or any(c not in '0123456789abcdef' for c in job_id):
                return self.json(404, {'error': '任务不存在'})
            directory = JOBS / job_id
            if len(parts) == 3:
                return self.file(directory / 'status.json', 'application/json; charset=utf-8')
            if parts[3] in {'reference.png', 'reference-2.png', 'reference-3.png', 'result.png', 'stage1.png'}:
                return self.file(directory / parts[3], 'image/png', url.query == 'download=1')
            if parts[3] == 'run.log':
                return self.file(directory / 'run.log', 'text/plain; charset=utf-8')
        self.json(404, {'error': '页面不存在'})

    def do_POST(self):
        global ACTIVE_JOB
        host = self.headers.get('Host')
        origin = self.headers.get('Origin')
        if host not in HOSTS or (origin and origin != f'http://{host}'):
            return self.json(403, {'error': '仅允许本机页面提交任务'})
        if urlsplit(self.path).path.startswith('/api/video/'):
            return video_proxy.proxy_request(self)
        if urlsplit(self.path).path.startswith('/api/local-videos/'):
            return video_local.handle_post(self)
        if urlsplit(self.path).path.startswith('/api/clips/'):
            return clips_store.handle_post(self)
        if self.headers.get_content_type() != 'application/json':
            return self.json(400, {'error': '请求格式有误'})
        if self.path == '/api/shutdown':
            if origin or self.headers.get('Sec-Fetch-Site') or self.headers.get('X-Workbench-Command') != 'shutdown':
                return self.json(403, {'error': '请用本机关闭脚本操作'})
            with LOCK, audio_jobs.LOCK:
                first_request = not SHUTTING_DOWN.is_set()
                SHUTTING_DOWN.set()
                busy = ACTIVE_JOB is not None or audio_jobs.ACTIVE is not None
            try:
                return self.json(202, {'state': 'shutting_down', 'waiting_for_jobs': busy})
            finally:
                if first_request:
                    threading.Thread(target=shutdown_after_jobs, args=(self.server,), daemon=True).start()
        if self.path == '/api/audio':
            return audio_jobs.submit(self, SHUTTING_DOWN)
        if self.path == '/api/model-downloads':
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 1024:
                    raise ValueError()
                model = json.loads(self.rfile.read(length))['id']
            except (KeyError, TypeError, ValueError):
                return self.json(400, {'error': '请选择列表中的模型'})
            if SHUTTING_DOWN.is_set():
                return self.json(409, {'error': '工作台正在关闭'})
            return self.json(*model_downloads.start(model))
        if self.path == '/api/stories':
            return self.submit_story()
        if self.path in {'/api/stories/redo-images', '/api/stories/decide-images'}:
            return self.edit_story_images()
        if self.path in {'/api/stories/delete-page', '/api/stories/redo-voice'}:
            return self.edit_story_page()
        if self.path == '/api/stories/delete':
            return self.delete_story()
        if self.path == '/api/stories/pin':
            return self.pin_story()
        if self.path in {'/api/groups', '/api/groups/delete'}:
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 180000:
                    raise ValueError()
                form = json.loads(self.rfile.read(length))
                group_id = form.get('id', '')
                deleting = self.path.endswith('/delete')
                if not deleting:
                    name = form['name'].strip()
                    if not 0 < len(name) <= 60:
                        raise ValueError()
                    prompts = prompt_list(form['prompts'])
                with LOCK:
                    groups = prompt_groups()
                    index = next((i for i, entry in enumerate(groups) if entry['id'] == group_id), None)
                    if (group_id or deleting) and index is None:
                        return self.json(404, {'error': '这个提示词分组已不存在'})
                    if deleting:
                        groups.pop(index)
                        saved = {'id': group_id}
                    else:
                        if index is None and len(groups) >= 50:
                            return self.json(400, {'error': '最多可以保存 50 个提示词分组'})
                        saved = {'id': group_id or secrets.token_hex(8), 'name': name, 'prompts': prompts}
                        if index is None:
                            groups.append(saved)
                        else:
                            groups[index] = saved
                    save_groups(groups)
                return self.json(200, saved)
            except (AttributeError, KeyError, TypeError, ValueError):
                return self.json(400, {'error': '请填写分组名称，每组添加 1–12 条完整提示词'})
            except OSError:
                return self.json(500, {'error': '分组保存失败'})
        if self.path == '/api/prompt-history/delete':
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 4096:
                    raise ValueError()
                ids = json.loads(self.rfile.read(length))['ids']
                if not isinstance(ids, list) or not 0 < len(ids) <= 100 or any(not isinstance(value, str) for value in ids):
                    raise ValueError()
            except (AttributeError, KeyError, TypeError, ValueError):
                return self.json(400, {'error': '请选择要删除的提示词记录，每次最多 100 条'})
            with LOCK:
                available = {record['id'] for record in prompt_history()}
                if not set(ids) <= available:
                    return self.json(409, {'error': '部分记录已被删除，请刷新后重试'})
                temporary = HIDDEN_PROMPTS.with_suffix('.tmp')
                temporary.write_text(json.dumps(sorted(hidden_prompts() | set(ids))), encoding='utf-8')
                temporary.replace(HIDDEN_PROMPTS)
            return self.json(200, {'deleted': len(set(ids))})
        if self.path == '/api/gallery/pin':
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 4096:
                    raise ValueError()
                form = json.loads(self.rfile.read(length))
                job_id, pinned = form['id'], form['pinned']
                if not isinstance(job_id, str) or not isinstance(pinned, bool):
                    raise ValueError()
            except (KeyError, TypeError, ValueError):
                return self.json(400, {'error': '照片置顶请求有误'})
            try:
                with LOCK:
                    available = {item['id'] for batch in gallery_batches() for item in batch['items']}
                    if job_id not in available:
                        return self.json(404, {'error': '照片已不存在，请刷新照片墙'})
                    current = gallery_pins()
                    pins = [value for value in current if value in available]
                    if pinned and job_id not in pins:
                        pins.insert(0, job_id)
                    elif not pinned and job_id in pins:
                        pins.remove(job_id)
                    if pins != current:
                        temporary = GALLERY_PINS.with_suffix('.tmp')
                        temporary.write_text(json.dumps(pins), encoding='utf-8')
                        temporary.replace(GALLERY_PINS)
            except (OSError, ValueError):
                return self.json(500, {'error': '无法保存照片的置顶状态'})
            return self.json(200, {'pins': pins})
        if self.path == '/api/gallery/delete':
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 4096:
                    raise ValueError()
                ids = json.loads(self.rfile.read(length))['ids']
                if not isinstance(ids, list) or not 0 < len(ids) <= 100 or any(not isinstance(value, str) for value in ids):
                    raise ValueError()
            except (AttributeError, KeyError, TypeError, ValueError):
                return self.json(400, {'error': '请先选择要移除的照片，每次最多 100 张'})
            with LOCK:
                available = {item['id'] for batch in gallery_batches() for item in batch['items']}
                if not set(ids) <= available:
                    return self.json(409, {'error': '有照片已被移除，请刷新后重试'})
                removed = []
                for job_id in dict.fromkeys(ids):
                    directory = JOBS / job_id
                    try:
                        (directory / 'result.png').rename(directory / 'removed.png')
                    except OSError:
                        continue
                    removed.append(job_id)
            return self.json(200, {'removed': removed})
        if self.path == '/api/presets':
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 180000:
                    raise ValueError('提示词列表过长')
                presets = prompt_list(json.loads(self.rfile.read(length)), allow_empty=True)
            except (AttributeError, KeyError, TypeError, ValueError):
                return self.json(400, {'error': '请检查提示词列表，每条最多 2000 字'} )
            try:
                with LOCK:
                    temporary = PRESETS.with_suffix('.tmp')
                    temporary.write_text(json.dumps(presets, ensure_ascii=False, indent=2), encoding='utf-8')
                    temporary.replace(PRESETS)
            except OSError:
                return self.json(500, {'error': '提示词列表保存失败'} )
            return self.json(200, presets)
        batch = self.path == '/api/batches'
        if not batch and self.path != '/api/jobs':
            return self.json(404, {'error': '页面不存在'})
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= MAX_PAYLOAD_BYTES:
                return self.json(413, {'error': '所有图片合计最大支持 32 MB'})
            data = json.loads(self.rfile.read(size))
            prompts = prompt_list(data['prompts']) if batch else prompt_list([data])
            model = data.get('model', 'flux')
            if model not in IMAGE_MODELS:
                return self.json(400, {'error': '这个模型已不可用，请刷新图片页'})
            missing = missing_files(model)
            if missing:
                return self.json(503, {'error': '模型或推理环境文件缺失：' + '、'.join(missing)})
            resolution = int(data.get('size', 768))
            dimensions = {}
            if model == 'krea2-zimage' and ('width' in data or 'height' in data):
                dimensions = {axis: data.get(axis) for axis in ('width', 'height')}
                if any(type(value) is not int or not 256 <= value <= 1024 or value % 16
                       for value in dimensions.values()):
                    return self.json(400, {'error': '宽度和高度须为 256–1024 px，且是 16 的倍数'})
            seed = int(data['seed']) if data.get('seed') not in ('', None) else secrets.randbits(32)
            strength = float(data.get('strength', 0.35))
            if resolution not in (512, 640, 768, 1024) or not 0 <= seed <= 4294967295 or not 0.1 <= strength <= 0.95:
                raise ValueError('请检查提示词、分辨率和种子')
            auxiliary = data.get('references', [])
            if not isinstance(auxiliary, list) or len(auxiliary) > 2:
                return self.json(400, {'error': '最多可以添加两张辅助参考图'})
            primary = data.get('image')
            main_images = data.get('images', [])
            if not isinstance(main_images, list) or len(main_images) > 12:
                return self.json(400, {'error': '每批最多可上传 12 张主图'})
            multiple = bool(main_images)
            if multiple and (not batch or len(main_images) < 2 or primary or len(prompts) != 1):
                return self.json(400, {'error': '多张主图需要共用一条提示词'})
            if model == 'flux' and not (primary or multiple):
                return self.json(400, {'error': 'FLUX 参考图编辑需要上传主图'})
            if (model != 'flux' and auxiliary) or (model in {'krea2', 'krea2-zimage'} and (primary or multiple)):
                return self.json(400, {'error': '所选流程不接收这些参考图，请检查模型设置'})
            mains = main_images if multiple else ([primary] if primary else [])
            uploads = [base64.b64decode(value, validate=True) for value in mains + auxiliary]
            if sum(map(len, uploads)) > MAX_TOTAL_IMAGE_BYTES:
                return self.json(413, {'error': '所有图片合计最大支持 32 MB'})
            primary_refs = [decode_image(raw, resolution) for raw in uploads[:len(mains)]]
            auxiliary_refs = [decode_image(raw, min(resolution, 512)) for raw in uploads[len(mains):]]
            references = primary_refs + auxiliary_refs
        except (AttributeError, ValueError, KeyError, TypeError, binascii.Error, OSError, Image.DecompressionBombError) as error:
            message = '请上传可读取的 PNG、JPEG 或 WebP 图片' if isinstance(error, (UnidentifiedImageError, OSError)) else '请检查图片、提示词和参数'
            return self.json(400, {'error': message})

        with LOCK:
            if SHUTTING_DOWN.is_set():
                return self.json(503, {'error': '工作台正在关闭，请重新启动后提交'})
            if ACTIVE_JOB is not None:
                return self.json(409, {'error': '已有图片任务在运行，请等它完成'})
            job_id = secrets.token_hex(8)
            directory = (BATCHES if batch else JOBS) / job_id
            directory.mkdir(parents=True)
            if not multiple:
                store_references(directory, references)
            if batch:
                items = []
                entries = prompts * len(primary_refs) if multiple else prompts
                for index, entry in enumerate(entries):
                    item_id = secrets.token_hex(8)
                    item_directory = JOBS / item_id
                    item_directory.mkdir(parents=True)
                    item_seed = (seed + index) % 2**32 if data.get('seed') not in ('', None) else secrets.randbits(32)
                    item_refs = [primary_refs[index], *auxiliary_refs] if multiple else references
                    if multiple:
                        store_references(item_directory, item_refs)
                    item = make_job(item_id, entry['prompt'], item_seed, resolution, len(item_refs), model, strength, 'queued')
                    item.update(dimensions)
                    item['title'] = f'主图 {index + 1}' if multiple else (entry['title'] or f'提示词 {index + 1}')
                    save_status(item_directory, item)
                    items.append(item)
                status = {'id': job_id, 'state': 'running', 'size': resolution,
                          'mode': 'multi-image' if multiple else ('single' if len(items) == 1 else 'batch'),
                          'model': model, 'reference_count': items[0]['reference_count'], 'items': items}
            else:
                status = make_job(job_id, prompts[0]['prompt'], seed, resolution, len(references), model, strength)
                status.update(dimensions)
            save_status(directory, status)
            ACTIVE_JOB = job_id
        response = {'id': job_id, 'state': status['state']} if batch else status.copy()
        threading.Thread(target=generate, args=(directory, status, directory if batch else None), daemon=False).start()
        self.json(202, response)


    def delete_story(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 4096:
                raise ValueError()
            data = json.loads(self.rfile.read(length))
            single = 'ids' not in data
            ids = [data['id']] if single else data['ids']
            if (not isinstance(ids, list) or not 0 < len(ids) <= 100
                    or any(not isinstance(story_id, str) or not re.fullmatch(r'[0-9a-f]{16}', story_id)
                           for story_id in ids)):
                raise ValueError()
            ids = list(dict.fromkeys(ids))
        except (KeyError, TypeError, ValueError):
            return self.json(400, {'error': '请选择有效的图文作品'})
        with LOCK:
            if ACTIVE_JOB in ids:
                return self.json(409, {'error': '所选作品中有正在生成的任务，请等待完成后再删除'})
            root = story_work.STORIES.resolve()
            sources = [root / story_id for story_id in ids]
            trash = root.with_name('stories-trash')
            try:
                if any(source.resolve() != source or not (source / 'status.json').is_file() for source in sources):
                    return self.json(404, {'error': '所选作品中有已被删除的作品，请刷新图文库'})
                trash.mkdir(exist_ok=True)
                if trash.resolve() != trash or any((trash / story_id).exists() for story_id in ids):
                    return self.json(409, {'error': '作品回收目录发生冲突，未能删除'})
            except OSError:
                return self.json(500, {'error': '无法将作品移到回收目录，请稍后重试'})
            deleted = []
            failed = []
            for source in sources:
                try:
                    source.rename(trash / source.name)
                    deleted.append(source.name)
                except OSError:
                    failed.append(source.name)
        if not deleted:
            return self.json(500, {'error': '无法将作品移到回收目录，请稍后重试'})
        return self.json(200, {'deleted': deleted[0]} if single else {'deleted': deleted, 'failed': failed})

    def pin_story(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 1024:
                raise ValueError()
            data = json.loads(self.rfile.read(length))
            story_id, pinned = data['id'], data['pinned']
            if not isinstance(story_id, str) or not re.fullmatch(r'[0-9a-f]{16}', story_id) or type(pinned) is not bool:
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            return self.json(400, {'error': '请选择有效的图文作品'})
        with LOCK:
            root = story_work.STORIES.resolve()
            source = root / story_id
            try:
                if source.resolve() != source or not (source / 'status.json').is_file():
                    return self.json(404, {'error': '作品已被删除或不存在'})
                marker = source / '.pinned'
                if pinned:
                    try:
                        marker.touch(exist_ok=False)
                    except FileExistsError:
                        pass
                else:
                    marker.unlink(missing_ok=True)
                pinned_at = story_pin_time(source)
            except OSError:
                return self.json(500, {'error': '无法保存作品钉住状态'})
        return self.json(200, {'id': story_id, 'pinned_at': pinned_at})

    def edit_story_page(self):
        global ACTIVE_JOB
        deleting = self.path.endswith('/delete-page')
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 4096:
                raise ValueError()
            data = json.loads(self.rfile.read(length))
            story_id, number = data['id'], data['page']
            if not isinstance(story_id, str) or not re.fullmatch(r'[0-9a-f]{16}', story_id) or type(number) is not int:
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            return self.json(400, {'error': '请选择有效的作品页面'})
        directory = story_work.STORIES / story_id
        with LOCK, audio_jobs.LOCK:
            try:
                status = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
            except FileNotFoundError:
                return self.json(404, {'error': '作品不存在'})
            pages = status['pages']
            if data.get('page_revision') != status.get('page_revision'):
                return self.json(409, {'error': '作品页码已更新，请刷新后重试'})
            if status['state'] != 'done' or not 1 <= number <= len(pages):
                return self.json(400, {'error': '请选择已完成作品中的页面'})
            if ACTIVE_JOB == story_id:
                return self.json(409, {'error': '请等待此作品的生成任务完成'})
            page = pages[number - 1]
            if deleting:
                if len(pages) == 1:
                    return self.json(409, {'error': '作品至少保留一页，可在图文库删除整部作品'})
                if any(item['state'] == 'ready' for item in (status.get('image_retry') or {}).get('items', [])):
                    return self.json(409, {'error': '请先处理待确认的候选图'})
                revision = secrets.token_hex(8)
                source = story_work.page_directory(directory, number, page)
                trash = story_work.STORIES.with_name('story-pages-trash')
                destination = trash / f'{story_id}-{revision}'
                try:
                    trash.mkdir(exist_ok=True)
                    source.rename(destination)
                    try:
                        for index, entry in enumerate(pages, 1):
                            entry.setdefault('slot', index)
                        pages.pop(number - 1)
                        status.update(page_revision=revision, voice_revision=revision)
                        status.pop('image_retry', None)
                        status.pop('voice_retry', None)
                        save_status(directory, status)
                    except OSError:
                        destination.rename(source)
                        raise
                except OSError:
                    return self.json(500, {'error': '无法将该页移到本地回收目录'})
                return self.json(200, status)
            if SHUTTING_DOWN.is_set() or ACTIVE_JOB is not None or audio_jobs.ACTIVE is not None:
                return self.json(409, {'error': '工作台正忙，请等当前任务完成'})
            if not page.get('narration', '').strip():
                return self.json(400, {'error': '这一页没有可用于生成的旁白稿'})
            missing = audio_jobs.missing_files(status.get('voice_model') or story_work.DEFAULT_VOICE_MODEL)
            if missing:
                return self.json(503, {'error': '本机缺少文件：' + '、'.join(missing)})
            status['voice_retry'] = {'id': secrets.token_hex(8), 'state': 'running', 'page': number}
            save_status(directory, status)
            ACTIVE_JOB = audio_jobs.ACTIVE = story_id
        threading.Thread(target=redo_story_voice, args=(directory, status), daemon=False).start()
        return self.json(202, status)

    def edit_story_images(self):
        global ACTIVE_JOB
        deciding = self.path.endswith('/decide-images')
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 150000:
                raise ValueError()
            data = json.loads(self.rfile.read(length))
            story_id = data['id']
            entries = data['pages']
            if (not isinstance(story_id, str) or not re.fullmatch(r'[0-9a-f]{16}', story_id)
                    or not isinstance(entries, list) or not 1 <= len(entries) <= 6):
                raise ValueError()
            numbers = entries if deciding else [entry['page'] for entry in entries]
            if any(type(number) is not int or not 1 <= number <= 6 for number in numbers) or len(set(numbers)) != len(numbers):
                raise ValueError()
            if deciding and data['action'] not in ('apply', 'discard'):
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            return self.json(400, {'error': '请选择要处理的作品图片'})

        directory = story_work.STORIES / story_id
        with LOCK, audio_jobs.LOCK:
            try:
                status = json.loads((directory / 'status.json').read_text(encoding='utf-8'))
            except FileNotFoundError:
                return self.json(404, {'error': '作品不存在'})
            pages = status['pages']
            if data.get('page_revision') != status.get('page_revision'):
                return self.json(409, {'error': '作品页码已更新，请刷新后重试'})
            if status['state'] != 'done' or any(number > len(pages) or not pages[number - 1].get('image') for number in numbers):
                return self.json(400, {'error': '请选择已生成的图片'})
            retry = status.get('image_retry')
            if deciding:
                if ACTIVE_JOB == story_id:
                    return self.json(409, {'error': '请等候选图生成完成'})
                if not retry or retry['id'] != data.get('retry_id'):
                    return self.json(409, {'error': '候选已更新，请刷新后查看'})
                if retry['state'] == 'running':
                    retry.update(state='error', message='重生成中断，原图已保留。')
                candidates = {item['page']: item for item in retry['items'] if item['state'] == 'ready'}
                apply = data['action'] == 'apply'
                if any(number not in candidates or (apply and not (
                        story_work.page_directory(directory, number, pages[number - 1]) / f"result-{retry['id']}.png").is_file())
                       for number in numbers):
                    return self.json(409, {'error': '候选图已处理或不存在，请刷新后查看'})
                for number in numbers:
                    candidate = candidates[number]
                    if apply:
                        pages[number - 1].update(edit=candidate['prompt'], image_revision=retry['id'],
                                                 image_seed=candidate['seed'])
                    candidate['state'] = 'applied' if apply else 'discarded'
                save_status(directory, status)
                if not apply:
                    for number in numbers:
                        try:
                            page = story_work.page_directory(directory, number, pages[number - 1])
                            (page / f"result-{retry['id']}.png").unlink(missing_ok=True)
                        except OSError:
                            pass
                return self.json(200, status)

            if SHUTTING_DOWN.is_set() or ACTIVE_JOB is not None or audio_jobs.ACTIVE is not None:
                return self.json(409, {'error': '工作台正忙，请等当前任务完成'})
            if retry and any(item['state'] == 'ready' for item in retry['items']):
                return self.json(409, {'error': '请先处理上一批待确认的图片'})
            missing = missing_files(status.get('image_model', 'flux'))
            if missing:
                return self.json(503, {'error': '本机缺少文件：' + '、'.join(missing)})
            items = []
            for entry, number in zip(entries, numbers, strict=True):
                prompt = entry.get('prompt', pages[number - 1].get('edit', ''))
                if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 4096 or '\0' in prompt:
                    return self.json(400, {'error': '每页改图提示词需有内容，最多 4096 字'})
                items.append({'page': number, 'prompt': prompt.strip(), 'seed': secrets.randbits(32), 'state': 'queued'})
            status['image_retry'] = {'id': secrets.token_hex(8), 'state': 'running', 'items': items}
            save_status(directory, status)
            ACTIVE_JOB = audio_jobs.ACTIVE = story_id
        threading.Thread(target=redo_story_images, args=(directory, status), daemon=False).start()
        return self.json(202, status)

    def submit_story(self):
        global ACTIVE_JOB
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= MAX_STORY_PAYLOAD_BYTES:
                return self.json(413, {'error': '图片合计最多 32 MB，上传配乐最多 24 MB'})
            data = json.loads(self.rfile.read(length))
            brief = data.get('brief', '').strip()
            image_instruction = data.get('image_instruction', '').strip()
            copy_style = data.get('copy_style', '').strip()
            voice_style = data['voice_style'].strip() if 'voice_style' in data else None
            music_prompt = data.get('music_prompt', '').strip()
            with_music = data.get('with_music', True)
            music_mode = data.get('music_mode', 'generate' if with_music else 'none')
            music_model = data.get('music_model', story_work.DEFAULT_MUSIC_MODEL) if music_mode == 'generate' else None
            images = data['images']
            size = int(data.get('size', 768))
            seconds = int(data.get('seconds', 20))
            image_model = data.get('image_model', 'flux')
            text_model = data.get('text_model', story_work.DEFAULT_TEXT_MODEL)
            voice_model = data.get('voice_model', story_work.DEFAULT_VOICE_MODEL)
            voice_mode = data.get('voice_mode', 'page')
            if (image_model not in STORY_IMAGE_MODELS or text_model not in story_work.TEXT_MODELS
                    or voice_model not in audio_jobs.MODELS or voice_mode not in story_work.VOICE_MODES
                    or music_mode not in {'generate', 'upload', 'none'}
                    or (music_mode == 'generate' and music_model not in story_work.MUSIC_MODELS)):
                return self.json(400, {'error': '请选择可用的生成模型和配乐方式'})
            if (not isinstance(images, list) or not 1 <= len(images) <= 6
                    or len(brief) > 2000 or len(music_prompt) > 800
                    or len(image_instruction) > 2000 or len(copy_style) > 800
                    or (voice_style is not None and len(voice_style) > 800)
                    or type(with_music) is not bool or size not in {512, 768, 1024}
                    or not 5 <= seconds <= 60):
                raise ValueError()
            missing = story_work.missing_files(text_model, voice_model, music_model)
            missing = list(dict.fromkeys(missing + missing_files(image_model)))
            if missing:
                return self.json(503, {'error': '本机缺少文件：' + '、'.join(missing)})
            uploads = [base64.b64decode(value, validate=True) for value in images]
            if sum(map(len, uploads)) > MAX_TOTAL_IMAGE_BYTES:
                return self.json(413, {'error': '所有图片合计最大支持 32 MB'})
            originals = [decode_image(raw, size) for raw in uploads]
        except (AttributeError, KeyError, TypeError, ValueError, OSError, Image.DecompressionBombError):
            return self.json(400, {'error': '请检查输入内容并上传 1–6 张可读取的图片'})

        music_upload = None
        music_filename = None
        music_title = None
        if music_mode == 'upload':
            try:
                uploaded = data['music_upload']
                music_title = Path(uploaded['name']).name
                extension = Path(music_title).suffix.lower().removeprefix('.')
                if extension not in story_work.MUSIC_FORMATS:
                    return self.json(400, {'error': '配乐支持 MP3、WAV、FLAC 或 M4A'})
                music_upload = base64.b64decode(uploaded['content'], validate=True)
                if len(music_upload) > story_work.MAX_MUSIC_BYTES:
                    return self.json(413, {'error': '上传配乐最多 24 MB'})
                story_work.validate_music(music_upload, extension)
                music_filename = 'music.' + extension
                music_title = music_title[:160]
            except (AttributeError, KeyError, TypeError, ValueError, OSError):
                return self.json(400, {'error': '请选择可播放的 MP3、WAV、FLAC 或 M4A 文件，M4A 使用 AAC 编码'})
        with LOCK, audio_jobs.LOCK:
            if SHUTTING_DOWN.is_set():
                return self.json(503, {'error': '工作台正在关闭，请重新启动后提交'})
            if ACTIVE_JOB is not None or audio_jobs.ACTIVE is not None:
                return self.json(409, {'error': '已有图片或音频任务在运行，请等它完成'})
            story_id = secrets.token_hex(8)
            directory = story_work.STORIES / story_id
            for index, image in enumerate(originals, 1):
                page = directory / str(index)
                page.mkdir(parents=True)
                store_references(page, [image])
            if music_filename:
                (directory / music_filename).write_bytes(music_upload)
            status = {'id': story_id, 'state': 'running', 'brief': brief, 'size': size,
                      'image_instruction': image_instruction, 'copy_style': copy_style,
                      'image_model': image_model, 'text_model': text_model,
                      'voice_model': voice_model, 'voice_mode': voice_mode,
                      'music_model': music_model, 'music_mode': music_mode,
                      'with_music': music_mode != 'none', 'music_prompt': music_prompt, 'seconds': seconds,
                      'music': bool(music_filename), 'music_file': music_filename, 'music_title': music_title,
                      'pages': [{} for _ in originals], 'stage': '等待运行'}
            if voice_style is not None:
                status['voice_style'] = voice_style
            status['model_labels'] = {
                'image': STORY_IMAGE_MODELS[image_model], 'text': story_work.TEXT_MODELS[text_model][0],
                'voice': audio_jobs.MODELS[voice_model], 'music': story_work.MUSIC_MODELS.get(music_model),
            }
            save_status(directory, status)
            ACTIVE_JOB = story_id
            audio_jobs.ACTIVE = story_id
        threading.Thread(target=generate_story, args=(directory, status), daemon=False).start()
        return self.json(202, {'id': story_id, 'state': 'running'})


if __name__ == '__main__':
    address = f'http://127.0.0.1:{PORT}/'
    try:
        server = ThreadingHTTPServer(('127.0.0.1', PORT), Handler)
    except OSError:
        if '--open' in sys.argv:
            with urllib.request.urlopen(address, timeout=2) as response:
                if b'<title>FLUX ' in response.read():
                    webbrowser.open(address)
                    sys.exit(0)
        raise
    with server:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        video_local.start_auto_migrator()
        print(f'FLUX 本地工作台 {address}', flush=True)
        if '--open' in sys.argv:
            threading.Timer(0.5, webbrowser.open, args=(address,)).start()
        server.serve_forever()
