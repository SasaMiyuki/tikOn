"""Local cast (character sheet), storyboard projects, shot generation, and video concat for tikOn."""
import base64
import http.client
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
from datetime import datetime
from http import HTTPStatus
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

import video_local

ROOT = Path(__file__).resolve().parent
CLIPS_DIR = ROOT / 'local_clips'
CAST_DIR = CLIPS_DIR / 'cast'
FRAMES_DIR = CLIPS_DIR / 'frames'
PROJECTS_DIR = CLIPS_DIR / 'projects'
EXPORTS_DIR = CLIPS_DIR / 'exports'
CAST_FILE = CAST_DIR / 'cast.json'

VIDEO_API_HOST = os.environ.get('VIDEO_API_HOST', '127.0.0.1')
VIDEO_API_PORT = int(os.environ.get('VIDEO_API_PORT', '8191'))
IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.webp'}

STORE_LOCK = threading.Lock()
ACTIVE_SHOT_BINDING = {}  # {project_id, shot_id, before_local_names: set}


def _ensure_dirs():
    for d in (CLIPS_DIR, CAST_DIR, FRAMES_DIR, PROJECTS_DIR, EXPORTS_DIR):
        d.mkdir(parents=True, exist_ok=True)


def _find_ffmpeg():
    return shutil.which('ffmpeg')


def _load_cast():
    _ensure_dirs()
    if not CAST_FILE.is_file():
        return []
    try:
        data = json.loads(CAST_FILE.read_text(encoding='utf-8'))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_cast(items):
    _ensure_dirs()
    tmp = CAST_FILE.with_suffix('.tmp')
    tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(CAST_FILE)


def _load_projects():
    _ensure_dirs()
    items = []
    for p in sorted(PROJECTS_DIR.glob('*.json')):
        try:
            data = json.loads(p.read_text(encoding='utf-8'))
            if isinstance(data, dict) and data.get('id'):
                items.append(data)
        except Exception:
            continue
    items.sort(key=lambda x: x.get('updated_at', ''), reverse=True)
    return items


def _save_project(proj):
    _ensure_dirs()
    pid = proj['id']
    if not re.fullmatch(r'[A-Za-z0-9_-]{4,40}', pid):
        raise ValueError('无效的项目 ID')
    proj['updated_at'] = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    dest = PROJECTS_DIR / f'{pid}.json'
    tmp = dest.with_suffix('.tmp')
    tmp.write_text(json.dumps(proj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(dest)
    return proj


def _get_project(pid):
    if not re.fullmatch(r'[A-Za-z0-9_-]{4,40}', str(pid)):
        raise ValueError('无效的项目 ID')
    dest = PROJECTS_DIR / f'{pid}.json'
    if not dest.is_file():
        raise FileNotFoundError('短片项目不存在')
    return json.loads(dest.read_text(encoding='utf-8'))


def _upload_file_to_remote(file_path):
    raw = file_path.read_bytes()
    conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=60)
    try:
        conn.request(
            'POST',
            f'/api/upload?name={quote(file_path.name)}',
            body=raw,
            headers={'Content-Length': str(len(raw))},
        )
        resp = conn.getresponse()
        body = resp.read().decode('utf-8', errors='replace')
        data = json.loads(body) if body else {}
        if resp.status != 200 or data.get('ok') is False:
            raise RuntimeError(data.get('error') or f'上传参考图失败 (HTTP {resp.status})')
        return data['rel_path']
    finally:
        conn.close()


def _extract_last_frame(video_path, out_png):
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError('本机未安装 ffmpeg，暂时无法自动截取上一段尾帧。请先安装 ffmpeg 或改用“固定主角 (Ref2VA)”模式。')
    cmd = [
        ffmpeg, '-y', '-sseof', '-0.1', '-i', str(video_path),
        '-frames:v', '1', '-q:v', '2', str(out_png),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if res.returncode != 0 or not out_png.is_file():
        raise RuntimeError(f'截取上一段尾帧失败: {res.stderr.strip()[:200]}')


def _bind_watcher(project_id, shot_id, before_names):
    """Watch local_videos for the newly auto-migrated video and attach it to this shot."""
    deadline = time.time() + 1800  # 30 min max
    while time.time() < deadline:
        time.sleep(3)
        current = video_local.list_local_videos()
        new_files = [v for v in current if v['name'] not in before_names]
        if new_files:
            newest = new_files[0]['name']
            with STORE_LOCK:
                try:
                    proj = _get_project(project_id)
                    for shot in proj.get('shots', []):
                        if shot.get('id') == shot_id:
                            shot['video_name'] = newest
                            shot['status'] = 'done'
                            break
                    _save_project(proj)
                except Exception:
                    pass
                ACTIVE_SHOT_BINDING.clear()
            return


def _serve_file(handler, target, download=False):
    if not target.is_file():
        return handler.json(404, {'ok': False, 'error': '文件不存在'})
    file_size = target.stat().st_size
    mime, _ = mimetypes.guess_type(str(target))
    if not mime:
        mime = 'application/octet-stream'

    range_header = handler.headers.get('Range')
    start, end = 0, file_size - 1
    status = HTTPStatus.OK
    if range_header and range_header.startswith('bytes='):
        spec = range_header.replace('bytes=', '', 1).split(',')[0].strip()
        parts = spec.split('-')
        if parts[0]:
            start = int(parts[0])
        if len(parts) > 1 and parts[1]:
            end = min(int(parts[1]), file_size - 1)
        if start > end or start >= file_size:
            handler.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
            handler.send_header('Content-Range', f'bytes */{file_size}')
            handler.send_header('Content-Length', '0')
            handler.end_headers()
            return
        status = HTTPStatus.PARTIAL_CONTENT

    length = max(0, end - start + 1)
    handler.send_response(status)
    handler.send_header('Content-Type', mime)
    handler.send_header('Accept-Ranges', 'bytes')
    handler.send_header('Content-Length', str(length))
    if status == HTTPStatus.PARTIAL_CONTENT:
        handler.send_header('Content-Range', f'bytes {start}-{end}/{file_size}')
    if download:
        handler.send_header('Content-Disposition', f'attachment; filename="{target.name}"')
    handler.end_headers()
    with target.open('rb') as f:
        f.seek(start)
        rem = length
        while rem > 0:
            chunk = f.read(min(256 * 1024, rem))
            if not chunk:
                break
            try:
                handler.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                break
            rem -= len(chunk)


def handle_get(handler):
    url = urlsplit(handler.path)
    qs = parse_qs(url.query)
    try:
        if url.path == '/api/clips/state':
            with STORE_LOCK:
                cast = _load_cast()
                projects = _load_projects()
            return handler.json(200, {
                'ok': True,
                'cast': cast,
                'projects': projects,
                'local_videos': video_local.list_local_videos(),
                'ffmpeg_available': bool(_find_ffmpeg()),
                'active_binding': dict(ACTIVE_SHOT_BINDING),
            })

        if url.path == '/api/clips/cast/image':
            fname = Path(unquote((qs.get('file') or [''])[0])).name
            return _serve_file(handler, CAST_DIR / fname)

        if url.path == '/api/clips/frames/image':
            fname = Path(unquote((qs.get('file') or [''])[0])).name
            return _serve_file(handler, FRAMES_DIR / fname)

        if url.path == '/api/clips/exports/media':
            fname = Path(unquote((qs.get('file') or [''])[0])).name
            dl = (qs.get('download') or ['0'])[0] == '1'
            return _serve_file(handler, EXPORTS_DIR / fname, download=dl)

        return handler.json(404, {'ok': False, 'error': 'Not found'})
    except Exception as exc:
        return handler.json(500, {'ok': False, 'error': str(exc)})


def handle_post(handler):
    url = urlsplit(handler.path)
    try:
        length = int(handler.headers.get('Content-Length', '0') or '0')
        if length > 32 * 1024 * 1024:
            return handler.json(413, {'ok': False, 'error': '请求体积过大'})
        body = json.loads(handler.rfile.read(length).decode('utf-8')) if length > 0 else {}

        if url.path == '/api/clips/cast':
            name = str(body.get('name', '')).strip()
            note = str(body.get('note', '')).strip()
            img_b64 = str(body.get('image_base64', '')).strip()
            img_name = str(body.get('image_name', 'ref.png')).strip()
            if not name:
                raise ValueError('请填写角色名称')
            if not img_b64:
                raise ValueError('请上传角色参考图')
            ext = Path(img_name).suffix.lower()
            if ext not in IMAGE_EXTS:
                ext = '.png'
            raw = base64.b64decode(img_b64)
            cid = 'cast_' + secrets.token_hex(4)
            fname = f'{cid}{ext}'
            _ensure_dirs()
            (CAST_DIR / fname).write_bytes(raw)
            entry = {
                'id': cid,
                'name': name,
                'note': note,
                'image_file': fname,
                'created_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            }
            with STORE_LOCK:
                items = _load_cast()
                items.append(entry)
                _save_cast(items)
            return handler.json(200, {'ok': True, 'member': entry})

        if url.path == '/api/clips/frames/upload':
            img_b64 = str(body.get('image_base64', '')).strip()
            img_name = str(body.get('image_name', 'frame.png')).strip()
            if not img_b64:
                raise ValueError('请选择要上传的图片')
            ext = Path(img_name).suffix.lower()
            if ext not in IMAGE_EXTS:
                ext = '.png'
            raw = base64.b64decode(img_b64)
            fname = f'frame_{secrets.token_hex(6)}{ext}'
            _ensure_dirs()
            (FRAMES_DIR / fname).write_bytes(raw)
            return handler.json(200, {'ok': True, 'file': fname})

        if url.path == '/api/clips/cast/delete':
            cid = str(body.get('id', '')).strip()
            with STORE_LOCK:
                items = _load_cast()
                target = next((x for x in items if x['id'] == cid), None)
                if not target:
                    raise ValueError('角色不存在')
                items = [x for x in items if x['id'] != cid]
                _save_cast(items)
                img = CAST_DIR / target['image_file']
                if img.is_file():
                    img.unlink()
            return handler.json(200, {'ok': True})

        if url.path == '/api/clips/projects':
            with STORE_LOCK:
                pid = str(body.get('id', '')).strip() or ('proj_' + secrets.token_hex(4))
                proj = {
                    'id': pid,
                    'title': str(body.get('title', '未命名短片')).strip() or '未命名短片',
                    'size': str(body.get('size', '640x360')).strip() or '640x360',
                    'fps': int(body.get('fps', 12)),
                    'audio': bool(body.get('audio', False)),
                    'shots': body.get('shots') if isinstance(body.get('shots'), list) else [],
                    'export_file': body.get('export_file', ''),
                    'created_at': body.get('created_at') or datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
                }
                saved = _save_project(proj)
            return handler.json(200, {'ok': True, 'project': saved})

        if url.path == '/api/clips/projects/delete':
            pid = str(body.get('id', '')).strip()
            if not re.fullmatch(r'[A-Za-z0-9_-]{4,40}', pid):
                raise ValueError('无效的项目 ID')
            dest = PROJECTS_DIR / f'{pid}.json'
            if dest.is_file():
                dest.unlink()
            return handler.json(200, {'ok': True})

        if url.path == '/api/clips/shots/generate':
            pid = str(body.get('project_id', '')).strip()
            shot_id = str(body.get('shot_id', '')).strip()
            with STORE_LOCK:
                proj = _get_project(pid)
                cast_map = {c['id']: c for c in _load_cast()}
                shots = proj.get('shots') or []
                idx = next((i for i, s in enumerate(shots) if s.get('id') == shot_id), None)
                if idx is None:
                    raise ValueError('分镜不存在')
                shot = shots[idx]

            mode = shot.get('mode', 'ref2va')
            prompt = str(shot.get('prompt', '')).strip()
            if not prompt:
                raise ValueError('请先填写本镜头的提示词')

            payload = {
                'mode': mode,
                'prompt': prompt,
                'size': proj.get('size', '640x360'),
                'seconds': shot.get('seconds', 5),
                'fps': proj.get('fps', 12),
                'gpu': 0,
                'audio': bool(proj.get('audio', False)),
                'name': f"{proj['id']}_s{idx + 1}",
            }

            if mode == 'ref2va':
                cast_ids = shot.get('cast_ids') or []
                if not cast_ids:
                    raise ValueError('“固定主角 (Ref2VA)”模式请至少勾选 1 位出场主角')
                uploaded = []
                ref_descs = []
                for cid in cast_ids[:9]:
                    member = cast_map.get(cid)
                    if not member:
                        continue
                    img_path = CAST_DIR / member['image_file']
                    if img_path.is_file():
                        uploaded.append(_upload_file_to_remote(img_path))
                        idx_num = len(uploaded)
                        note_part = f"（{member['note']}）" if member.get('note') else ''
                        ref_descs.append(f"图{idx_num}为{member['name']}{note_part}")
                if not uploaded:
                    raise ValueError('未找到选中主角的参考图文件')
                if shot.get('auto_cast_prompt', True) and ref_descs:
                    payload['prompt'] = f"参考图对应：{'；'.join(ref_descs)}。\n{prompt}"
                payload['model'] = 'minimax-h3-ref2va'
                payload['ref_images'] = uploaded
            elif mode == 'fl2va':
                first_remote = ''
                last_remote = ''
                first_file = str(shot.get('first_frame_file', '')).strip()
                last_file = str(shot.get('last_frame_file', '')).strip()

                if first_file:
                    fp = FRAMES_DIR / Path(first_file).name
                    if not fp.is_file():
                        raise ValueError('找不到已上传的首帧图片文件')
                    first_remote = _upload_file_to_remote(fp)
                elif shot.get('use_prev_tail') and idx > 0 and shots[idx - 1].get('video_name'):
                    prev_video = video_local.LOCAL_VIDEO_DIR / shots[idx - 1]['video_name']
                    if not prev_video.is_file():
                        raise ValueError('找不到上一段分镜的本地视频文件')
                    with tempfile.TemporaryDirectory(prefix='tailframe-') as td:
                        frame_png = Path(td) / f'{shot_id}_first.png'
                        _extract_last_frame(prev_video, frame_png)
                        first_remote = _upload_file_to_remote(frame_png)

                if last_file:
                    lp = FRAMES_DIR / Path(last_file).name
                    if not lp.is_file():
                        raise ValueError('找不到已上传的尾帧图片文件')
                    last_remote = _upload_file_to_remote(lp)

                if not first_remote and not last_remote:
                    raise ValueError('“首尾帧 (FL2VA)”模式请至少上传首帧或尾帧图片（或勾选承接上一段尾帧）')

                payload['model'] = 'minimax-h3-fl2va-turbo'
                if first_remote:
                    payload['first_image'] = first_remote
                if last_remote:
                    payload['last_image'] = last_remote
            else:
                payload['model'] = 'minimax-h3-fl2va-turbo'

            before_names = {v['name'] for v in video_local.list_local_videos()}
            raw_payload = json.dumps(payload).encode('utf-8')
            conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=30)
            try:
                conn.request('POST', '/api/generate', body=raw_payload, headers={
                    'Content-Type': 'application/json',
                    'Content-Length': str(len(raw_payload)),
                })
                resp = conn.getresponse()
                resp_data = json.loads(resp.read().decode('utf-8', errors='replace'))
                if resp.status != 200 or resp_data.get('ok') is False:
                    return handler.json(resp.status, resp_data)
            finally:
                conn.close()

            with STORE_LOCK:
                proj = _get_project(pid)
                for s in proj.get('shots', []):
                    if s.get('id') == shot_id:
                        s['status'] = 'running'
                        break
                _save_project(proj)
                ACTIVE_SHOT_BINDING.clear()
                ACTIVE_SHOT_BINDING.update({'project_id': pid, 'shot_id': shot_id})

            threading.Thread(
                target=_bind_watcher,
                args=(pid, shot_id, before_names),
                daemon=True,
            ).start()
            return handler.json(200, {'ok': True, 'task': resp_data.get('task')})

        if url.path == '/api/clips/projects/concat':
            pid = str(body.get('project_id', '')).strip()
            ffmpeg = _find_ffmpeg()
            if not ffmpeg:
                raise RuntimeError('本机未检测到 ffmpeg，无法执行本地拼接。安装 ffmpeg 到 PATH 后即可一键拼接成片。')
            with STORE_LOCK:
                proj = _get_project(pid)
            video_files = []
            for s in proj.get('shots', []):
                vname = s.get('video_name')
                if vname:
                    vp = video_local.LOCAL_VIDEO_DIR / vname
                    if vp.is_file():
                        video_files.append(vp)
            if len(video_files) < 2:
                raise ValueError('至少需要 2 段已生成的分镜视频才能拼接成片')

            _ensure_dirs()
            out_name = f"{pid}_{datetime.now().strftime('%Y%m%d_%H%M%S')}.mp4"
            out_path = EXPORTS_DIR / out_name
            with tempfile.TemporaryDirectory(prefix='concat-') as td:
                list_file = Path(td) / 'list.txt'
                lines = [f"file '{str(vp).replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'" for vp in video_files]
                list_file.write_text('\n'.join(lines) + '\n', encoding='utf-8')
                cmd = [
                    ffmpeg, '-y', '-f', 'concat', '-safe', '0', '-i', str(list_file),
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart',
                    str(out_path),
                ]
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
                if res.returncode != 0 or not out_path.is_file():
                    raise RuntimeError(f'拼接失败: {res.stderr.strip()[-240:]}')

            with STORE_LOCK:
                proj = _get_project(pid)
                proj['export_file'] = out_name
                _save_project(proj)
            return handler.json(200, {'ok': True, 'export_file': out_name})

        return handler.json(404, {'ok': False, 'error': 'Not found'})
    except ValueError as exc:
        return handler.json(400, {'ok': False, 'error': str(exc)})
    except Exception as exc:
        return handler.json(500, {'ok': False, 'error': str(exc)})
