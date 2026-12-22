import io
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import time
import wave
from pathlib import Path
from urllib.request import Request, urlopen

import audio_jobs
from comfy_image import ComfyRenderer, missing_files as missing_comfy_files
from workbench_config import DATA_DIR, asset_path, default_model_path


ROOT = Path(__file__).resolve().parent
STORIES = DATA_DIR / 'stories'
DEFAULT_TEXT_MODEL = 'qwen3-instruct'
DEFAULT_VOICE_MODEL = 'fish-s2'
DEFAULT_MUSIC_MODEL = 'stable-audio-3-small-music'
VOICE_MODES = {'page', 'continuous'}
MUSIC_MODELS = {DEFAULT_MUSIC_MODEL: 'Stable Audio 3 Small Music'}
MAX_MUSIC_BYTES = 24 * 1024 * 1024
MUSIC_FORMATS = {'mp3': ('audio/mpeg', 'mp3'), 'wav': ('audio/wav', 'wav'),
                 'flac': ('audio/flac', 'flac'), 'm4a': ('audio/mp4', 'mov')}
TEXT_MODELS = {
    DEFAULT_TEXT_MODEL: ('Qwen3 4B Instruct 2507 · Q4', asset_path('story_text', 'weights')),
    'qwen3': ('Qwen3 4B · Q4', default_model_path('flux', 'text_encoders')),
}
MUSIC_MODEL = asset_path('story_music', 'checkpoints')
MUSIC_ENCODER = asset_path('story_music', 'text_encoders')
LLAMA = asset_path('runtime', 'llama_server')
PROMPT_SECTIONS = {
    '主题': 'brief', '作品主题': 'brief',
    '改图': 'image', '改图要求': 'image', '改图提示词': 'image',
    '文案语气': 'copy_style', '文案风格': 'copy_style',
    '旁白语气': 'voice_style', '旁白风格': 'voice_style',
}
KEEP_VISUAL_MEDIUM = 'Keep the reference image’s visual medium, subject identity and composition unless the edit explicitly changes them.'


def split_story_brief(brief, image_instruction, copy_style, voice_style=None):
    sections = {'brief': [], 'image': [], 'copy_style': [], 'voice_style': []}
    section = 'brief'
    for line in brief.splitlines():
        line = line.rstrip()
        if line.endswith('\\'):
            line = line[:-1].rstrip()
        parts = re.split(r'[：:]', line, maxsplit=1)
        label = parts[0].strip()
        if len(parts) == 2 and label in PROMPT_SECTIONS:
            section = PROMPT_SECTIONS[label]
            line = parts[1].lstrip()
        sections[section].append(line)
    theme, edit, copy, voice = ('\n'.join(lines).strip() for lines in sections.values())
    # Older requests sent one shared style in copy_style.
    narration = (voice or copy_style or copy) if voice_style is None else (voice_style or voice)
    return theme, image_instruction or edit, copy_style or copy, narration


def missing_text_files(model):
    return [path.name for path in (TEXT_MODELS[model][1], LLAMA) if not path.is_file()]


def missing_files(text_model, voice_model, music_model):
    missing = missing_text_files(text_model) + audio_jobs.missing_files(voice_model)
    return missing + (missing_comfy_files('story_music') if music_model else [])


def validate_music(raw, extension):
    import av

    try:
        with av.open(io.BytesIO(raw), format=MUSIC_FORMATS[extension][1]) as container:
            stream = next(iter(container.streams.audio), None)
            if stream is None or not next(container.decode(stream), None):
                raise ValueError('音频文件没有可播放的音轨。')
            if extension == 'm4a' and stream.codec_context.name != 'aac':
                raise ValueError('M4A 配乐请使用 AAC 编码。')
    except av.FFmpegError as error:
        raise ValueError('无法读取配乐，请上传有效的 MP3、WAV、FLAC 或 M4A 文件。') from error


def page_directory(directory, number, page):
    return directory / str(int(page.get('slot', number)))


def page_voice_file(directory, number, page):
    revision = page.get('voice_revision', '')
    filename = f'result-{revision}.wav' if re.fullmatch(r'[0-9a-f]{16}', revision) else 'result.wav'
    return page_directory(directory, number, page) / 'voice' / filename


def continuous_voice(directory, pages):
    import av

    output = io.BytesIO()
    rate = 24000
    paths = [page_voice_file(directory, index, page)
             for index, page in enumerate(pages, 1) if page.get('voice')]
    with wave.open(output, 'wb') as result:
        result.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        for index, path in enumerate(paths):
            if index:
                result.writeframesraw(b'\0' * (rate * 2 * 3 // 10))
            resampler = av.AudioResampler(format='s16', layout='mono', rate=rate)
            try:
                with av.open(str(path), format='wav') as audio:
                    for frame in audio.decode(audio=0):
                        for chunk in resampler.resample(frame):
                            result.writeframesraw(chunk.to_ndarray().tobytes())
                    for chunk in resampler.resample(None):
                        result.writeframesraw(chunk.to_ndarray().tobytes())
            except av.FFmpegError as error:
                raise OSError('无法读取旁白音轨') from error
    return output.getvalue()


def page_schema(count, limits):
    fields = {field: {'type': 'string', 'minLength': 1, 'maxLength': limit} for field, limit in limits.items()}
    page = {'type': 'object', 'additionalProperties': False, 'required': list(fields), 'properties': fields}
    pages = {'type': 'array', 'minItems': count, 'maxItems': count, 'items': page}
    return {'type': 'object', 'additionalProperties': False, 'required': ['pages'], 'properties': {'pages': pages}}


def request_script(address, auth, system, brief, schema, max_tokens):
    request = Request(address + '/v1/chat/completions', json.dumps({
        'messages': [{'role': 'system', 'content': system}, {'role': 'user', 'content': brief}],
        'temperature': 0.4, 'repeat_penalty': 1.12, 'max_tokens': max_tokens, 'stream': True,
        'response_format': {'type': 'json_schema',
                            'json_schema': {'name': 'story', 'strict': True, 'schema': schema}},
    }).encode(), auth | {'Content-Type': 'application/json'})
    with urlopen(request, timeout=120) as response:
        return read_script(response)


def write_script(directory, brief, count, model, voice_model, make_music_prompt,
                 image_instruction='', copy_style='', voice_style=''):
    limits = {'title': 24, 'caption': 100, 'narration': 90}
    edit_rule = (
        '每页 edit 用一句简短英文写明明确的视觉要求。保留原图的照片、插画等视觉媒介，'
        '只在用户明确提出改图风格时转换。文字语气、语言和角色口吻不属于改图风格。'
    )
    separate_edits = bool((copy_style or voice_style) and not image_instruction)
    if not image_instruction and not separate_edits:
        limits['edit'] = 320
    schema = page_schema(count, limits)
    system = (
        f'你是图文短片编辑。写恰好 {count} 页，每页对应用户上传顺序中的一张参考图。'
        '你只看到用户要求，不能假设参考图上确实有什么。'
        '每页写短标题 title、40字以内正文 caption、25字以内旁白 narration。'
        '这三个字段默认用中文，用户明确指定其他语言时跟随其要求。'
        '文案语气只控制标题 title 和正文 caption，旁白语气只控制旁白 narration。'
        '某项语气留空时，根据作品主题决定。'
        '按页推进，避免重复正文。'
    )
    if 'edit' in limits:
        system += edit_rule
    if voice_model == 'kokoro':
        system += 'narration 必须用自然日语朗读句，其余文字保持用户指定的语言。'
    if make_music_prompt:
        schema['required'].append('music')
        schema['properties']['music'] = {'type': 'string', 'minLength': 1, 'maxLength': 240}
        system += 'music 是一句依据作品主题写的英文纯音乐描述。'
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    address = f'http://127.0.0.1:{port}'
    api_key = secrets.token_hex(24)
    auth = {'Authorization': f'Bearer {api_key}'}
    with (directory / 'text.log').open('wb') as log:
        process = subprocess.Popen(
            [str(LLAMA), '-m', str(TEXT_MODELS[model][1]), '-ngl', '0', '-c', '4096', '-np', '1',
             '--reasoning', 'off', '--host', '127.0.0.1', '--port', str(port), '--api-key', api_key],
            cwd=LLAMA.parent, stdout=log, stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            for _ in range(90):
                if process.poll() is not None:
                    raise RuntimeError('分镜模型启动失败')
                try:
                    with urlopen(Request(address + '/health', headers=auth), timeout=2) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(1)
            else:
                raise RuntimeError('分镜模型启动超时')
            instructions = [f'作品主题：{brief}']
            if copy_style:
                instructions.append(f'文案语气：{copy_style}')
            if voice_style:
                instructions.append(f'旁白语气：{voice_style}')
            copy_brief = '\n'.join(instructions)
            result = request_script(address, auth, system, copy_brief, schema, 240 + 310 * count)
            if separate_edits:
                edits = request_script(address, auth, f'按参考图顺序写恰好 {count} 条改图指令。' + edit_rule,
                                       brief, page_schema(count, {'edit': 320}), 100 + 150 * count)
                for page, edit in zip(result['pages'], edits['pages'], strict=True):
                    page['edit'] = edit['edit']
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=8)
    if (len(result['pages']) != count or (make_music_prompt and not result['music'].strip())
            or any(not page[field].strip() for page in result['pages'] for field in limits)):
        raise RuntimeError('分镜模型输出的页数或文案不完整')
    for page in result['pages']:
        edit = image_instruction or page['edit'].strip()
        if not edit:
            raise RuntimeError('分镜模型没有生成改图提示词')
        page['edit'] = edit + '\n' + KEEP_VISUAL_MEDIUM
    return result


def read_script(response):
    content = ''
    for line in response:
        if not line.startswith(b'data: '):
            continue
        data = line[6:].strip()
        if data == b'[DONE]':
            break
        choice = json.loads(data)['choices'][0]
        content += choice['delta'].get('content') or ''
        if content.rstrip().endswith('}'):
            try:
                return json.loads(content)
            except json.JSONDecodeError:
                pass
    raise RuntimeError('分镜模型未生成完整的文案')


def render_music(directory, prompt, seconds):
    with ComfyRenderer('story_music') as worker:
        graph = {}

        def node(kind, **inputs):
            key = str(len(graph) + 1)
            graph[key] = {'class_type': kind, 'inputs': inputs}
            return [key, 0]

        model = node('CheckpointLoaderSimple', ckpt_name=MUSIC_MODEL.name)
        clip = node('CLIPLoader', clip_name=MUSIC_ENCODER.name, type='stable_audio', device='cpu')
        positive = node('CLIPTextEncode', clip=clip, text=prompt + '. Instrumental only, no vocals.')
        negative = node('CLIPTextEncode', clip=clip, text='vocals, speech, singing')
        latent = node('EmptyLatentAudio', seconds=float(seconds), batch_size=1)
        samples = node('KSampler', model=model, positive=positive, negative=negative,
                       latent_image=latent, seed=secrets.randbits(32), steps=8, cfg=1.0,
                       sampler_name='lcm', scheduler='simple', denoise=1.0)
        audio = node('VAEDecodeAudio', samples=samples, vae=[model[0], 2])
        save, _ = node('SaveAudio', audio=audio, filename_prefix='story-music')
        try:
            prompt_id = worker.request('/prompt', {'prompt': graph})['prompt_id']
            for _ in range(600):
                result = worker.request(f'/history/{prompt_id}').get(prompt_id)
                if result:
                    if result['status']['status_str'] != 'success':
                        raise RuntimeError('Stable Audio 生成失败')
                    entry = result['outputs'][save]['audio'][0]
                    shutil.copyfile(worker.directory / 'output' / entry['subfolder'] / entry['filename'],
                                    directory / 'music.flac')
                    return
                if worker.process.poll() is not None:
                    break
                time.sleep(1)
            raise RuntimeError('Stable Audio 后台停止或超时')
        finally:
            shutil.copyfile(worker.log, directory / 'music.log')


def produce(directory, status, render_page, save):
    status.update(stage='生成分镜文案')
    save(directory, status)
    voice_model = status['voice_model']
    generate_music = status['music_mode'] == 'generate'
    theme, image_instruction, copy_style, voice_style = split_story_brief(
        status['brief'], status.get('image_instruction', ''), status.get('copy_style', ''), status.get('voice_style'))
    status.update(image_instruction=image_instruction, copy_style=copy_style, voice_style=voice_style)
    script = write_script(directory, theme or '生成一个简短的图文作品。', len(status['pages']),
                          status['text_model'], voice_model, generate_music and not status['music_prompt'],
                          image_instruction, copy_style, voice_style)
    for page, text in zip(status['pages'], script['pages'], strict=True):
        page.update(text)
    env = dict(os.environ, HF_HUB_OFFLINE='1', PYTHONUTF8='1')
    for index, page in enumerate(status['pages'], 1):
        page_dir = directory / str(index)
        status['stage'] = f'第 {index} 页 · 生成图片'
        save(directory, status)
        render_page(page_dir, page['edit'])
        page['image'] = True
        status['stage'] = f'第 {index} 页 · 生成旁白'
        save(directory, status)
        voice_dir = page_dir / 'voice'
        voice_dir.mkdir()
        audio_jobs.save_status(voice_dir, {'text': page['narration'][:600], 'model': voice_model, 'speed': 1.0})
        audio_jobs.render_voice(voice_dir, voice_model, env)
        page['voice'] = True
    if generate_music:
        status['stage'] = '生成背景音乐'
        status['music_prompt_used'] = status['music_prompt'] or script['music']
        save(directory, status)
        render_music(directory, status['music_prompt_used'], status['seconds'])
        status['music'] = True
        status['music_file'] = 'music.flac'
