"""One fresh HTTP server per run. No proxy, external calls, or raw request logs."""
import base64
import collections
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import time

PIXEL = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class MockServer(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.counts = collections.Counter()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, data, kind="application/json", code=200):
        if not isinstance(data, (str, bytes)):
            data = json.dumps(data)
        payload = data if isinstance(data, bytes) else data.encode()
        self.send_response(code)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(payload)))
        if code == 429:
            self.send_header("Retry-After", "1")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == "/counts":
            return self.send(self.server.counts.copy())
        if self.path not in ("/control", "/initial", "/refresh", "/passive", "/table"):
            return self.send({}, code=404)
        self.server.counts[self.path] += 1
        self.send(PIXEL, "image/png")

    def do_POST(self):
        mode = self.path.split("/")[1]
        size = int(self.headers.get("Content-Length", 0))
        if mode not in ("sse", "broken", "compat", "rate", "slow") or not 0 < size <= 65536:
            return self.send({}, code=400)
        self.server.counts[mode] += 1
        body = json.loads(self.rfile.read(size))
        if mode == "slow":
            # The client should have timed out and closed the connection.
            time.sleep(3)
            return
        if mode == "rate" and self.server.counts[mode] == 1:
            return self.send({"error": {"message": "rate limited"}}, code=429)
        if mode == "compat" and body.get("stream"):
            return self.send({"error": {"message": "Unsupported parameter: stream"}}, code=422)
        msg = {"content": json.dumps({"b0": "译文成功"}, ensure_ascii=False)}
        if not body.get("stream"):
            return self.send({"choices": [{"message": msg}]})
        data = "data: " + json.dumps({"choices": [{"delta": msg}]}, ensure_ascii=False) + "\r\n\r\n"
        if mode == "broken":
            data += 'data: {"error":{"message":"mock failure"}}\r\n\r\n'
        self.send(data + "data: [DONE]\r\n\r\n", "text/event-stream")
