import json
import os
import shutil
import socket
import subprocess
import sys
import sysconfig
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from PIL import Image

from workbench_config import IMAGE_PROFILES, asset_path, comfy_assets, write_comfy_paths

COMFY = asset_path('runtime', 'comfyui')
GGUF_NODES = COMFY / 'custom_nodes' / 'ComfyUI-GGUF-main'


def missing_files(mode):
    profiles = ('story_music',) if mode == 'story_music' else IMAGE_PROFILES[mode]
    files = [COMFY / 'main.py']
    if mode != 'story_music':
        files.append(GGUF_NODES / 'loader.py')
    for profile in profiles:
        files.extend(comfy_assets(profile).values())
    return [path.name for path in dict.fromkeys(files) if not path.is_file()]


class ComfyRenderer:
    def __init__(self, mode):
        self.mode = mode
        self.process = None

    def __enter__(self):
        self.temp = tempfile.TemporaryDirectory(prefix='workbench-comfy-')
        self.directory = Path(self.temp.name)
        self.log = self.directory / 'comfy.log'
        try:
            self.start()
        except Exception:
            self.__exit__()
            raise
        return self

    def start(self):
        music = self.mode == 'story_music'
        profiles = ('story_music',) if music else IMAGE_PROFILES[self.mode]
        if not music:
            loader = self.directory / 'custom_nodes' / 'ComfyUI-GGUF'
            shutil.copytree(GGUF_NODES, loader, ignore=shutil.ignore_patterns('__pycache__', '.git'))
            if 'krea2' in profiles:
                loader_file = loader / 'loader.py'
                source = loader_file.read_text(encoding='utf-8-sig')
                start = source.index('IMG_ARCH_LIST = {')
                end = source.index('}', start)
                if '"krea2"' not in source[start:end] and "'krea2'" not in source[start:end]:
                    source = source[:end] + ', "krea2"' + source[end:]
                    loader_file.write_text(source, encoding='utf-8')
        model_paths = self.directory / 'model_paths.yaml'
        write_comfy_paths(model_paths, *profiles)
        with socket.socket() as port_socket:
            port_socket.bind(('127.0.0.1', 0))
            port = port_socket.getsockname()[1]
        self.address = f'http://127.0.0.1:{port}'
        env = dict(os.environ, HF_HUB_OFFLINE='1', PYTHONUTF8='1')
        env['PYTHONPATH'] = sysconfig.get_path('purelib')
        with self.log.open('wb') as output:
            self.process = subprocess.Popen(
                [sys._base_executable, '-B', str(COMFY / 'main.py'),
                 '--base-directory', str(self.directory), '--extra-model-paths-config', str(model_paths),
                 '--listen', '127.0.0.1', '--port', str(port), '--disable-auto-launch', '--lowvram'],
                cwd=self.directory, env=env,
                stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        deadline = time.monotonic() + 90
        while self.process.poll() is None and time.monotonic() < deadline:
            try:
                node = 'CheckpointLoaderSimple' if music else 'UnetLoaderGGUF'
                if node in self.request(f'/object_info/{node}'):
                    return
            except (OSError, RuntimeError):
                pass
            time.sleep(1)
        details = self.log.read_text(encoding='utf-8', errors='replace')[-1500:]
        code = self.process.poll()
        reason = '启动超时' if code is None else f'退出代码 {code}'
        raise RuntimeError(f'ComfyUI 后台{reason}。{details}')

    def __exit__(self, *_):
        try:
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
                self.process.wait(timeout=8)
        finally:
            self.temp.cleanup()

    def request(self, path, payload=None):
        request = Request(self.address + path, data=None if payload is None else json.dumps(payload).encode(),
                          headers={'Content-Type': 'application/json'})
        try:
            with urlopen(request, timeout=15) as response:
                body = response.read()
        except HTTPError as error:
            raise RuntimeError(error.read().decode(errors='replace')) from error
        except URLError as error:
            raise RuntimeError(f'无法连接本机 ComfyUI：{error.reason}') from error
        return json.loads(body) if body else {}

    def render(self, mode, prompt, seed, size, destination, source=None, strength=1.0, *, dimensions=None):
        is_krea = mode == 'krea2'
        assets = comfy_assets(mode)
        graph = {}

        def node(kind, **inputs):
            key = str(len(graph) + 1)
            graph[key] = {'class_type': kind, 'inputs': inputs}
            return [key, 0]

        weights = node('UnetLoaderGGUF', unet_name=assets['diffusion_models'].name)
        if not is_krea:
            weights = node('ModelSamplingAuraFlow', model=weights, shift=3)
        clip = node('CLIPLoader', clip_name=assets['text_encoders'].name,
                    type='krea2' if is_krea else 'lumina2', device='cpu')
        positive = node('CLIPTextEncode', clip=clip, text=prompt)
        negative = node('ConditioningZeroOut', conditioning=positive)
        decoder = node('VAELoader', vae_name=assets['vae'].name)
        if source:
            with Image.open(source) as image:
                dimensions = tuple(max(16, dimension // 16 * 16) for dimension in image.size)
                image.convert('RGB').resize(dimensions, Image.Resampling.LANCZOS).save(
                    self.directory / 'input' / 'source.png')
            image_input = node('LoadImage', image='source.png')
            latent = node('VAEEncode', pixels=image_input, vae=decoder)
        else:
            width, height = dimensions or (size, size)
            latent = node('EmptyLatentImage' if is_krea else 'EmptySD3LatentImage',
                          width=width, height=height, batch_size=1)
        samples = node('KSampler', model=weights, positive=positive, negative=negative,
                       latent_image=latent, seed=seed, steps=8, cfg=1,
                       sampler_name='euler' if is_krea else 'res_multistep',
                       scheduler='simple', denoise=strength if source else 1.0)
        image = node('VAEDecode', samples=samples, vae=decoder)
        save, _ = node('SaveImage', images=image, filename_prefix=mode)
        prompt_id = self.request('/prompt', {'prompt': graph})['prompt_id']
        deadline = time.monotonic() + 900
        while self.process.poll() is None and time.monotonic() < deadline:
            job = self.request(f'/history/{prompt_id}').get(prompt_id)
            if job:
                if job['status']['status_str'] != 'success':
                    raise RuntimeError(f'{mode} 出图失败：{job["status"]["messages"][-1][1].get("exception_message", "")}')
                result = job['outputs'][save]['images'][0]
                output = self.directory / 'output' / result['filename']
                shutil.copyfile(output, destination)
                output.unlink()
                return
            time.sleep(1)
        raise RuntimeError(f'{mode} 出图超时或后台已停止。')
