import hashlib
import json
import shutil
import threading
import time
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from workbench_config import MODEL_DIR, asset_path, default_model_path, has_model_override


ROOT = Path(__file__).resolve().parent
CATALOG = json.loads((ROOT / 'model-catalog.json').read_text(encoding='utf-8'))
LOCK = threading.Lock()
JOBS = {}
ACTIVE = None
BLOCK_SIZE = 1024 * 1024


def runtime_checks(runtime):
    comfy = asset_path('runtime', 'comfyui')
    checks = {
        'image': ((comfy / 'main.py', 'ComfyUI'),
                  (comfy / 'custom_nodes' / 'ComfyUI-GGUF-main' / 'loader.py', 'ComfyUI-GGUF')),
        'music': ((comfy / 'main.py', 'ComfyUI'),),
        'text': ((asset_path('runtime', 'llama_server'), 'llama.cpp'),),
        'fish': ((asset_path('runtime', 'fish_library'), 's2.cpp'),),
        'kokoro': ((asset_path('runtime', 'kokoro_python'), 'Kokoro Python 环境'),),
    }
    return [label for path, label in checks[runtime] if not path.is_file()]


def destination(item):
    if item.get('use_default'):
        return default_model_path(item['profile'], item['key'])
    return asset_path(item['profile'], item['key'])


def file_state(item):
    path = destination(item)
    custom = not item.get('use_default') and has_model_override(item['profile'], item['key'])
    try:
        size = path.stat().st_size if path.is_file() else None
    except FileNotFoundError:
        size = None
    if size is not None:
        state = 'present' if custom or size == item['size'] else 'different'
    else:
        state = 'custom_missing' if custom else 'missing'
    return {'name': path.name, 'path': str(path), 'size': item['size'], 'state': state}


def overview():
    with LOCK:
        jobs = {model: job.copy() for model, job in JOBS.items()}
        active = ACTIVE
    models = []
    for model, profile in CATALOG.items():
        assets = [file_state(item) for item in profile['files']]
        models.append({
            'id': model, 'label': profile['label'], 'type': profile['type'], 'files': assets,
            'runtime_missing': runtime_checks(profile['runtime']),
            'source': 'https://huggingface.co/' + profile['files'][0]['repo'],
            'job': jobs.get(model),
        })
    return {'models': models, 'active': active, 'model_directory': str(MODEL_DIR)}


def update_job(model, **fields):
    with LOCK:
        JOBS[model].update(fields)


def transfer(item, path, progress):
    """Resume one pinned artifact and publish it only after verifying its digest."""
    size = item['size']
    url = f"https://huggingface.co/{item['repo']}/resolve/{item['revision']}/{quote(item['file'])}"
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + '.part')
    for attempt in range(3):
        offset = partial.stat().st_size if partial.exists() else 0
        if offset > size:
            raise ValueError(f'{path.name} 的部分文件超出预期大小')
        if offset == size:
            break
        if shutil.disk_usage(path.parent).free < size - offset:
            raise ValueError(f'{path.name} 所在磁盘的剩余空间不足')
        headers = {'Accept-Encoding': 'identity', 'User-Agent': 'Local-AI-Workbench/1'}
        if offset:
            headers['Range'] = f'bytes={offset}-'
        try:
            with urlopen(Request(url, headers=headers), timeout=30) as response:
                if response.status == 206:
                    if response.headers.get('Content-Range') != f'bytes {offset}-{size - 1}/{size}':
                        raise ValueError(f'{path.name} 的续传范围无效')
                elif response.status == 200:
                    offset = 0
                else:
                    raise OSError('下载源返回了无效的响应')
                with partial.open('ab' if offset else 'wb') as output:
                    while chunk := response.read(BLOCK_SIZE):
                        if offset + len(chunk) > size:
                            raise ValueError(f'{path.name} 超出预期大小')
                        output.write(chunk)
                        offset += len(chunk)
                        progress(offset)
            if offset != size:
                raise OSError('文件下载不完整')
            break
        except HTTPError as error:
            if error.code not in {408, 429, 500, 502, 503, 504}:
                raise ValueError(f'{path.name} 的下载源返回 HTTP {error.code}') from error
            if attempt == 2:
                raise ValueError(f'下载源暂不可用（HTTP {error.code}），可以重试') from error
        except (OSError, HTTPException):
            if attempt == 2:
                raise ValueError('下载连接中断或无法写入文件，可以重试') from None
        time.sleep(attempt + 1)
    progress(size)
    with partial.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
    if digest != item['sha256']:
        partial.unlink()
        raise ValueError(f'{path.name} 的 SHA-256 校验失败，请重试下载')
    if path.exists():
        raise ValueError(f'{path.name} 在下载期间被创建，已保留现有文件')
    partial.rename(path)


def run(model, files):
    global ACTIVE
    completed = 0
    try:
        for item in files:
            path = destination(item)
            update_job(model, file=path.name, received=completed)
            transfer(item, path, lambda received: update_job(model, received=completed + received))
            completed += item['size']
        update_job(model, state='done', received=completed, file='')
    except (OSError, ValueError) as error:
        update_job(model, state='error', message=str(error))
    finally:
        with LOCK:
            ACTIVE = None


def start(model):
    global ACTIVE
    if not isinstance(model, str) or model not in CATALOG:
        return 400, {'error': '请选择列表中的模型'}
    with LOCK:
        if ACTIVE is not None:
            return 409, {'error': '已有模型正在下载，请等它完成'}
        assets = CATALOG[model]['files']
        items = [(item, file_state(item)) for item in assets]
        if any(status['state'] in {'different', 'custom_missing'} for _, status in items):
            return 409, {'error': '已有文件大小不同或设置了自定义路径，请先核对本地配置'}
        missing = [item for item, status in items if status['state'] == 'missing']
        if not missing:
            return 200, {'state': 'done'}
        JOBS[model] = {'state': 'running', 'received': 0, 'total': sum(item['size'] for item in missing), 'file': ''}
        ACTIVE = model
    threading.Thread(target=run, args=(model, missing), daemon=True).start()
    return 202, {'state': 'running'}
