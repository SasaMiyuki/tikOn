"""Local video storage and safe remote-to-local migration for tikOn."""
import http.client
import json
import mimetypes
import os
import re
import threading
import time
from datetime import datetime
from http import HTTPStatus
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
LOCAL_VIDEO_DIR = ROOT / 'local_videos'
VIDEO_API_HOST = os.environ.get('VIDEO_API_HOST', '127.0.0.1')
VIDEO_API_PORT = int(os.environ.get('VIDEO_API_PORT', '8191'))
VIDEO_SUFFIXES = {'.mp4', '.mov', '.webm', '.mkv'}
SETTINGS_FILE = LOCAL_VIDEO_DIR / '.settings.json'
MIGRATE_LOCK = threading.Lock()
AUTO_STATE = {
    'last_migrated': [],
    'last_migrated_at': '',
    'last_error': '',
}
KEEPALIVE_STATE = {
    'count': 0,
    'last_ping_at': '',
    'last_ok': None,
    'last_summary': '',
    'last_error': '',
}
_WORKER_STARTED = False


def get_settings():
    _ensure_dir()
    data = {
        'auto_migrate': True,
        'keepalive_enabled': True,
        'keepalive_interval': 60,
    }
    if SETTINGS_FILE.is_file():
        try:
            saved = json.loads(SETTINGS_FILE.read_text(encoding='utf-8'))
            if isinstance(saved, dict):
                if isinstance(saved.get('auto_migrate'), bool):
                    data['auto_migrate'] = saved['auto_migrate']
                if isinstance(saved.get('keepalive_enabled'), bool):
                    data['keepalive_enabled'] = saved['keepalive_enabled']
                if isinstance(saved.get('keepalive_interval'), int) and 15 <= saved['keepalive_interval'] <= 480:
                    data['keepalive_interval'] = saved['keepalive_interval']
        except Exception:
            pass
    return data


def save_settings(auto_migrate=None, keepalive_enabled=None, keepalive_interval=None):
    _ensure_dir()
    data = get_settings()
    if auto_migrate is not None:
        data['auto_migrate'] = bool(auto_migrate)
    if keepalive_enabled is not None:
        data['keepalive_enabled'] = bool(keepalive_enabled)
    if keepalive_interval is not None:
        iv = int(keepalive_interval)
        if not 15 <= iv <= 480:
            raise ValueError('保活间隔需在 15–480 秒之间')
        data['keepalive_interval'] = iv
    tmp = SETTINGS_FILE.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(SETTINGS_FILE)
    return data


def run_keepalive_ping():
    conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=8)
    now_str = datetime.now().strftime('%H:%M:%S')
    try:
        conn.request('GET', '/api/status')
        resp = conn.getresponse()
        raw = resp.read()
        data = json.loads(raw.decode('utf-8', errors='replace')) if raw else {}
        if resp.status != 200 or data.get('ok') is False:
            raise RuntimeError(data.get('error') or f'HTTP {resp.status}')
        gpus = data.get('gpus') or []
        g0 = f"GPU0 {gpus[0]['mem_used_mb']}MB/{gpus[0]['util_pct']}%" if gpus else 'OK'
        KEEPALIVE_STATE['count'] += 1
        KEEPALIVE_STATE['last_ping_at'] = now_str
        KEEPALIVE_STATE['last_ok'] = True
        KEEPALIVE_STATE['last_summary'] = g0
        KEEPALIVE_STATE['last_error'] = ''
        return dict(KEEPALIVE_STATE)
    except Exception as exc:
        KEEPALIVE_STATE['last_ping_at'] = now_str
        KEEPALIVE_STATE['last_ok'] = False
        KEEPALIVE_STATE['last_error'] = str(exc)
        return dict(KEEPALIVE_STATE)
    finally:
        conn.close()


def _keepalive_loop():
    last_run = 0.0
    while True:
        time.sleep(3)
        try:
            cfg = get_settings()
            if not cfg.get('keepalive_enabled', True):
                continue
            interval = int(cfg.get('keepalive_interval', 60))
            if time.time() - last_run >= interval:
                last_run = time.time()
                run_keepalive_ping()
        except Exception as exc:
            KEEPALIVE_STATE['last_error'] = str(exc)


def _fetch_remote_videos():
    conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=5)
    try:
        conn.request('GET', '/api/videos')
        resp = conn.getresponse()
        if resp.status != 200:
            return []
        raw = resp.read()
        data = json.loads(raw.decode('utf-8', errors='replace'))
        return data.get('videos') or []
    except Exception:
        return []
    finally:
        conn.close()


def _auto_migrate_loop():
    while True:
        time.sleep(5)
        try:
            if not get_settings().get('auto_migrate', True):
                continue
            remote_videos = _fetch_remote_videos()
            if not remote_videos:
                continue
            now_ts = time.time()
            # Only auto-migrate finished videos (managed sidecar written, or untouched > 5s)
            ready = [
                v for v in remote_videos
                if (v.get('size_bytes') or 0) > 0 and (v.get('managed') or (now_ts - (v.get('mtime') or now_ts)) > 5)
            ]
            if not ready:
                continue
            with MIGRATE_LOCK:
                migrated_names = []
                for item in ready:
                    try:
                        res = migrate_one(item)
                        migrated_names.append(res['local_name'])
                    except Exception as exc:
                        AUTO_STATE['last_error'] = str(exc)
                if migrated_names:
                    AUTO_STATE['last_migrated'] = migrated_names
                    AUTO_STATE['last_migrated_at'] = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
                    AUTO_STATE['last_error'] = ''
        except Exception as exc:
            AUTO_STATE['last_error'] = str(exc)


def start_auto_migrator():
    global _WORKER_STARTED
    if _WORKER_STARTED:
        return
    _WORKER_STARTED = True
    threading.Thread(target=_auto_migrate_loop, name='video-auto-migrator', daemon=True).start()
    threading.Thread(target=_keepalive_loop, name='video-ssh-keepalive', daemon=True).start()


def _ensure_dir():
    LOCAL_VIDEO_DIR.mkdir(parents=True, exist_ok=True)


def _safe_filename(name):
    base = Path(name).name
    cleaned = re.sub(r'[^A-Za-z0-9._-]+', '_', base).strip('._')
    if not cleaned:
        raise ValueError('无效的文件名')
    if Path(cleaned).suffix.lower() not in VIDEO_SUFFIXES:
        raise ValueError('不支持的视频文件格式')
    return cleaned


def _safe_local_file(name):
    base = Path(name).name
    if not base or base != name or '..' in base:
        raise ValueError('无效的本地文件名')
    target = (LOCAL_VIDEO_DIR / base).resolve()
    root_resolved = LOCAL_VIDEO_DIR.resolve()
    if not str(target).startswith(str(root_resolved) + os.sep):
        raise ValueError('路径越界')
    return target


def list_local_videos():
    _ensure_dir()
    items = []
    for path in LOCAL_VIDEO_DIR.iterdir():
        if not path.is_file() or path.suffix.lower() not in VIDEO_SUFFIXES:
            continue
        sidecar = path.with_suffix('.json')
        meta = None
        if sidecar.is_file():
            try:
                meta = json.loads(sidecar.read_text(encoding='utf-8'))
            except Exception:
                meta = None
        stat = path.stat()
        prov = (meta or {}).get('provenance') or {}
        items.append({
            'id': str(prov.get('prompt_id') or ''),
            'source': 'local',
            'managed': meta is not None,
            'name': path.name,
            'rel_path': f'local:{path.name}',
            'size_bytes': stat.st_size,
            'mtime': stat.st_mtime,
            'mtime_str': datetime.fromtimestamp(stat.st_mtime).strftime('%Y-%m-%d %H:%M:%S'),
            'prompt': (meta or {}).get('requested_prompt') or (meta or {}).get('prompt') or '',
            'mode': (meta or {}).get('mode') or '',
            'metadata': meta,
        })
    items.sort(key=lambda x: x['mtime'], reverse=True)
    return items


def _download_remote_video(rel_path, dest_tmp):
    conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=300)
    try:
        conn.request('GET', f'/api/media?path={quote(rel_path, safe="/")}')
        resp = conn.getresponse()
        if resp.status != 200:
            detail = resp.read(1024).decode('utf-8', errors='replace')
            raise RuntimeError(f'下载远程视频失败 (HTTP {resp.status}): {detail}')
        expected = resp.getheader('Content-Length')
        expected_len = int(expected) if expected and expected.isdigit() else None
        written = 0
        with dest_tmp.open('wb') as f:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                f.write(chunk)
                written += len(chunk)
        if expected_len is not None and written != expected_len:
            raise RuntimeError(f'下载不完整 ({written}/{expected_len} bytes)')
        if written == 0:
            raise RuntimeError('下载的视频为空文件')
        return written
    finally:
        conn.close()


def _delete_remote_video(job_id, rel_path):
    payload = json.dumps({'id': job_id, 'rel_path': rel_path}).encode('utf-8')
    conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=30)
    try:
        conn.request('POST', '/api/videos/delete', body=payload, headers={
            'Content-Type': 'application/json',
            'Content-Length': str(len(payload)),
        })
        resp = conn.getresponse()
        raw = resp.read()
        data = json.loads(raw.decode('utf-8', errors='replace')) if raw else {}
        if resp.status != 200 or data.get('ok') is False:
            raise RuntimeError(data.get('error') or f'HTTP {resp.status}')
        return data
    finally:
        conn.close()


def migrate_one(item):
    _ensure_dir()
    rel_path = str(item.get('rel_path', '')).strip()
    job_id = str(item.get('id', '')).strip()
    raw_name = str(item.get('name', '') or Path(rel_path).name).strip()
    if not rel_path or rel_path.startswith('local:'):
        raise ValueError('只能迁移远程视频')

    safe_name = _safe_filename(raw_name)
    dest = LOCAL_VIDEO_DIR / safe_name
    if dest.exists():
        stem = dest.stem
        suf = dest.suffix
        idx = 1
        while (LOCAL_VIDEO_DIR / f'{stem}_{idx}{suf}').exists():
            idx += 1
        dest = LOCAL_VIDEO_DIR / f'{stem}_{idx}{suf}'

    tmp = dest.with_suffix(dest.suffix + '.part')
    try:
        written = _download_remote_video(rel_path, tmp)
        expected_size = item.get('size_bytes')
        if isinstance(expected_size, int) and expected_size > 0 and written != expected_size:
            raise RuntimeError(f'文件大小校验不一致 (本地 {written} != 远程 {expected_size})')

        meta = item.get('metadata')
        if not isinstance(meta, dict):
            meta = {
                'prompt': item.get('prompt', ''),
                'mode': item.get('mode', ''),
                'provenance': {'prompt_id': job_id} if job_id else {},
            }
        else:
            meta = dict(meta)
        meta['local_migration'] = {
            'migrated_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            'remote_rel_path': rel_path,
            'local_file': dest.name,
        }

        sidecar = dest.with_suffix('.json')
        sidecar_tmp = sidecar.with_suffix('.json.tmp')
        sidecar_tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        sidecar_tmp.replace(sidecar)
        tmp.replace(dest)
    except Exception:
        if tmp.exists():
            tmp.unlink()
        raise

    # Only delete remote after local video + metadata are safely committed
    remote_deleted = True
    remote_warning = None
    try:
        _delete_remote_video(job_id, rel_path)
    except Exception as exc:
        remote_deleted = False
        remote_warning = f'已保存到本地 ({dest.name})，但删除远程失败: {exc}'

    return {
        'local_name': dest.name,
        'remote_deleted': remote_deleted,
        'warning': remote_warning,
    }


def _serve_local_media(handler, name, download=False):
    target = _safe_local_file(name)
    if not target.is_file():
        return handler.json(404, {'ok': False, 'error': '本地视频不存在'})

    file_size = target.stat().st_size
    mime, _ = mimetypes.guess_type(str(target))
    if not mime:
        mime = 'application/octet-stream'

    range_header = handler.headers.get('Range')
    start = 0
    end = file_size - 1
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
        remaining = length
        while remaining > 0:
            chunk = f.read(min(256 * 1024, remaining))
            if not chunk:
                break
            try:
                handler.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                break
            remaining -= len(chunk)


def handle_get(handler):
    url = urlsplit(handler.path)
    qs = parse_qs(url.query)
    try:
        if url.path == '/api/local-videos':
            return handler.json(200, {
                'ok': True,
                'dir': str(LOCAL_VIDEO_DIR),
                'settings': get_settings(),
                'auto_state': AUTO_STATE,
                'keepalive_state': KEEPALIVE_STATE,
                'videos': list_local_videos(),
            })
        if url.path == '/api/local-videos/settings':
            return handler.json(200, {
                'ok': True,
                'settings': get_settings(),
                'auto_state': AUTO_STATE,
                'keepalive_state': KEEPALIVE_STATE,
            })
        if url.path == '/api/local-videos/media':
            name = unquote((qs.get('name') or [''])[0])
            download = (qs.get('download') or ['0'])[0] == '1'
            return _serve_local_media(handler, name, download=download)
        return handler.json(404, {'ok': False, 'error': 'Not found'})
    except ValueError as exc:
        return handler.json(400, {'ok': False, 'error': str(exc)})
    except Exception as exc:
        return handler.json(500, {'ok': False, 'error': str(exc)})


def handle_post(handler):
    url = urlsplit(handler.path)
    try:
        length = int(handler.headers.get('Content-Length', '0') or '0')
        body = json.loads(handler.rfile.read(length).decode('utf-8')) if length > 0 else {}

        if url.path == '/api/local-videos/settings':
            updated = save_settings(
                auto_migrate=body.get('auto_migrate') if 'auto_migrate' in body else None,
                keepalive_enabled=body.get('keepalive_enabled') if 'keepalive_enabled' in body else None,
                keepalive_interval=body.get('keepalive_interval') if 'keepalive_interval' in body else None,
            )
            return handler.json(200, {'ok': True, 'settings': updated, 'keepalive_state': KEEPALIVE_STATE})

        if url.path == '/api/local-videos/keepalive-ping':
            st = run_keepalive_ping()
            return handler.json(200, {'ok': True, 'keepalive_state': st})

        if url.path == '/api/local-videos/migrate':
            items = body.get('items')
            if items is None:
                items = [body]
            if not isinstance(items, list) or not items or len(items) > 100:
                raise ValueError('请选择要迁移的远程视频')
            migrated = []
            failed = []
            warnings = []
            with MIGRATE_LOCK:
                for item in items:
                    try:
                        res = migrate_one(item)
                        migrated.append(res['local_name'])
                        if res.get('warning'):
                            warnings.append(res['warning'])
                    except Exception as exc:
                        failed.append({'item': item.get('name') or item.get('rel_path'), 'error': str(exc)})
            return handler.json(200, {
                'ok': True,
                'dir': str(LOCAL_VIDEO_DIR),
                'migrated': migrated,
                'failed': failed,
                'warnings': warnings,
            })

        if url.path == '/api/local-videos/delete':
            names = body.get('names')
            if names is None and body.get('name'):
                names = [body['name']]
            if not isinstance(names, list) or not names or len(names) > 100:
                raise ValueError('请选择要删除的本地视频')
            deleted = []
            failed = []
            for name in names:
                try:
                    target = _safe_local_file(str(name))
                    if target.is_file():
                        target.unlink()
                    sidecar = target.with_suffix('.json')
                    if sidecar.is_file():
                        sidecar.unlink()
                    deleted.append(name)
                except Exception as exc:
                    failed.append({'item': name, 'error': str(exc)})
            return handler.json(200, {'ok': True, 'deleted': deleted, 'failed': failed})

        return handler.json(404, {'ok': False, 'error': 'Not found'})
    except ValueError as exc:
        return handler.json(400, {'ok': False, 'error': str(exc)})
    except Exception as exc:
        return handler.json(500, {'ok': False, 'error': str(exc)})
