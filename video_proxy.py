"""Reverse proxy /api/video/* requests to the remote Hiniman SSH tunnel (127.0.0.1:8191)."""
import http.client
import json
import os
from urllib.parse import urlsplit

VIDEO_API_HOST = os.environ.get('VIDEO_API_HOST', '127.0.0.1')
VIDEO_API_PORT = int(os.environ.get('VIDEO_API_PORT', '8191'))
HOP_BY_HOP = {
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailers', 'transfer-encoding', 'upgrade', 'host',
}


def proxy_request(handler):
    url = urlsplit(handler.path)
    # Map /api/video/<rest> -> /api/<rest>
    suffix = url.path[len('/api/video'):]
    target_path = '/api' + suffix + (f'?{url.query}' if url.query else '')

    headers = {}
    for key, val in handler.headers.items():
        if key.lower() not in HOP_BY_HOP:
            headers[key] = val
    headers['Host'] = f'{VIDEO_API_HOST}:{VIDEO_API_PORT}'

    length = int(handler.headers.get('Content-Length', '0') or '0')
    body = handler.rfile.read(length) if length > 0 else None

    conn = http.client.HTTPConnection(VIDEO_API_HOST, VIDEO_API_PORT, timeout=60)
    try:
        conn.request(handler.command, target_path, body=body, headers=headers)
        upstream = conn.getresponse()

        handler.send_response(upstream.status)
        for key, val in upstream.getheaders():
            if key.lower() not in HOP_BY_HOP:
                handler.send_header(key, val)
        handler.end_headers()

        while True:
            chunk = upstream.read(256 * 1024)
            if not chunk:
                break
            try:
                handler.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                break
    except Exception as exc:
        payload = json.dumps({
            'ok': False,
            'error': f'无法连接远程视频后端 ({VIDEO_API_HOST}:{VIDEO_API_PORT})，请确认已运行 start-tunnel.bat 且远程 ./manage start 已启动。({exc})',
        }, ensure_ascii=False).encode('utf-8')
        handler.send_response(502)
        handler.send_header('Content-Type', 'application/json; charset=utf-8')
        handler.send_header('Content-Length', str(len(payload)))
        handler.end_headers()
        handler.wfile.write(payload)
    finally:
        conn.close()
