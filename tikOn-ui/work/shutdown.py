import http.client
import json
import socket
import time


HOST = '127.0.0.1'
PORT = 8765


def main():
    connection = http.client.HTTPConnection(HOST, PORT, timeout=5)
    try:
        connection.request('POST', '/api/shutdown', '{}', {
            'Content-Type': 'application/json',
            'X-Workbench-Command': 'shutdown',
        })
        response = connection.getresponse()
        if response.status != 202:
            print(f'关闭请求未被工作台接受（HTTP {response.status}）。')
            return 1
        status = json.load(response)
    except ConnectionRefusedError:
        print('工作台已经关闭。')
        return 0
    except (OSError, ValueError, http.client.HTTPException) as error:
        print(f'无法确认工作台状态：{error}')
        return 1
    finally:
        connection.close()

    if status.get('state') != 'shutting_down':
        print('本机服务没有确认关闭。')
        return 1
    if status['waiting_for_jobs']:
        print('正在等当前图片和音频任务完成。', flush=True)
    timeouts = 0
    while True:
        try:
            with socket.create_connection((HOST, PORT), timeout=2):
                pass
            timeouts = 0
        except ConnectionRefusedError:
            print('工作台已关闭。')
            return 0
        except TimeoutError:
            timeouts += 1
            if timeouts >= 2:
                print('本机端口已停止响应，工作台已关闭。')
                return 0
        time.sleep(0.5)


if __name__ == '__main__':
    raise SystemExit(main())
