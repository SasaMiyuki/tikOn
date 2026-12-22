import json
import math
import os
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

from workbench_config import DATA_DIR, asset_path

ROOT = Path(__file__).resolve().parent
JOBS = DATA_DIR / 'audio-renders'
PYTHON = asset_path('runtime', 'kokoro_python')
FISH_LIBRARY = asset_path('runtime', 'fish_library')
FISH_MODEL = asset_path('fish', 'weights')
FISH_TOKENIZER = asset_path('fish', 'tokenizer')
MODELS = {'kokoro': 'Kokoro 82M', 'fish-s2': 'Fish Audio S2 Pro · Q5'}
LOCK = threading.Lock()
ACTIVE = None


def save_status(directory, status):
    temporary = directory / 'status.tmp'
    temporary.write_text(json.dumps(status, ensure_ascii=False), encoding='utf-8')
    temporary.replace(directory / 'status.json')


def render_fish(directory, env):
    import numpy as np
    from scipy.io import wavfile

    output = directory / 'result.wav'
    command = [sys._base_executable, '-B', str(ROOT / 'work' / 'run-fish-s2.py'),
               str(FISH_LIBRARY), str(FISH_MODEL), str(FISH_TOKENIZER), str(directory)]
    with (directory / 'run.log').open('w', encoding='utf-8') as log:
        for backend in ('vulkan', 'cpu'):
            log.write(f'Fish Audio S2 Pro · Q5 · {backend.upper()}\n')
            log.flush()
            output.unlink(missing_ok=True)
            try:
                run = subprocess.run([*command, backend], cwd=FISH_LIBRARY.parent, env=env, stdout=log,
                                     stderr=subprocess.STDOUT, timeout=600,
                                     creationflags=subprocess.CREATE_NO_WINDOW)
            except subprocess.TimeoutExpired:
                log.write('Inference timed out.\n')
                continue
            if run.returncode == 0 and output.is_file():
                rate, samples = wavfile.read(output)
                if samples.size and np.isfinite(samples).all() and np.any(samples):
                    if samples.dtype.kind == 'f':
                        pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype(np.int16)
                        temporary = output.with_suffix('.tmp')
                        wavfile.write(temporary, rate, pcm)
                        temporary.replace(output)
                        samples = pcm
                    return {'backend': 'Vulkan GPU' if backend == 'vulkan' else 'CPU',
                            'duration_seconds': round(len(samples) / rate, 2), 'sample_rate': rate,
                            'channels': 1 if samples.ndim == 1 else samples.shape[1],
                            'format': f'WAV · PCM {samples.dtype.itemsize * 8} 位'}
    raise RuntimeError('Fish Audio 生成失败，请查看运行日志。')


def missing_files(model):
    if model == 'kokoro':
        assets = [PYTHON, *(asset_path('kokoro', key) for key in ('config', 'weights', 'voice'))]
    else:
        assets = [FISH_LIBRARY, FISH_MODEL, FISH_TOKENIZER]
    return [path.name for path in assets if not path.is_file()]


def render_voice(directory, model, env):
    if model == 'fish-s2':
        return render_fish(directory, env)
    run = subprocess.run([str(PYTHON), str(ROOT / 'work' / 'run-kokoro.py'), str(directory)],
                         cwd=ROOT, env=env, capture_output=True, text=True,
                         encoding='utf-8', errors='replace', timeout=300,
                         creationflags=subprocess.CREATE_NO_WINDOW)
    (directory / 'run.log').write_text(run.stdout + '\n' + run.stderr, encoding='utf-8')
    if run.returncode or not (directory / 'result.wav').is_file():
        raise RuntimeError('Kokoro 音频生成失败，请查看运行日志。')
    return json.loads(run.stdout.strip().splitlines()[-1])


def generate(directory, status):
    global ACTIVE
    started = time.monotonic()
    try:
        env = dict(os.environ, HF_HUB_OFFLINE='1', PYTHONUTF8='1')
        status.update(render_voice(directory, status['model'], env))
        status.update(state='done', elapsed_seconds=round(time.monotonic() - started, 1))
    except (OSError, RuntimeError, ValueError, EOFError, subprocess.TimeoutExpired) as error:
        status.update(state='error', message=str(error))
    finally:
        try:
            save_status(directory, status)
        finally:
            with LOCK:
                ACTIVE = None


def submit(handler, shutting_down):
    global ACTIVE
    try:
        length = int(handler.headers.get('Content-Length', '0'))
        if not 0 < length <= 16384:
            return handler.json(413, {'error': '请将台词控制在 600 个字符以内。'})
        data = json.loads(handler.rfile.read(length))
        model = data.get('model', 'kokoro')
        text = data['text'].strip()
        speed = float(data.get('speed', 1)) if model == 'kokoro' else None
        if model not in MODELS or not 0 < len(text) <= 600 or '\0' in text:
            raise ValueError()
        if speed is not None and (not math.isfinite(speed) or not 0.75 <= speed <= 1.25):
            raise ValueError()
    except (AttributeError, KeyError, ValueError, TypeError):
        return handler.json(400, {'error': '请输入 1–600 个字符，语速范围为 0.75–1.25。'})
    missing = missing_files(model)
    if missing:
        return handler.json(503, {'error': MODELS[model] + ' 缺少本地文件：' + '、'.join(missing)})
    with LOCK:
        if shutting_down.is_set():
            return handler.json(503, {'error': '工作台正在关闭，请重新启动后提交'})
        if ACTIVE is not None:
            return handler.json(409, {'error': '上一段音频还在生成，请稍后重试。'})
        job_id = secrets.token_hex(8)
        directory = JOBS / job_id
        directory.mkdir(parents=True)
        status = {'id': job_id, 'state': 'running', 'text': text, 'model': model,
                  'model_label': MODELS[model],
                  'voice': asset_path('kokoro', 'voice').stem if model == 'kokoro' else '模型默认音色'}
        if speed is not None:
            status['speed'] = round(speed, 2)
        save_status(directory, status)
        ACTIVE = job_id
    threading.Thread(target=generate, args=(directory, status), daemon=False).start()
    return handler.json(202, {'id': job_id, 'state': 'running'})
