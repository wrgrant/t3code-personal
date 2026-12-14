"""A stand-in for Ollama's OpenAI endpoint: logs each request, answers with a short SSE stream.

  fake_ollama.py PORT LOG [--slow SECONDS]
LOG gets one JSON line per request: {"t": epoch, "path", "model", "event": "start"|"end"|"aborted"}.
--slow streams one chunk a second for that many seconds (for cancel-while-running tests).
"""
import argparse, http.server, json, time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port", type=int)
    ap.add_argument("log")
    ap.add_argument("--slow", type=float, default=0)
    a = ap.parse_args()

    def log(**kw):
        with open(a.log, "a") as f:
            f.write(json.dumps({"t": time.time(), **kw}) + "\n")

    class H(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            log(path=self.path, event="get")
            body = json.dumps({"version": "fake"}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            n = int(self.headers.get("content-length", 0))
            body = json.loads(self.rfile.read(n) or b"{}")
            model = body.get("model")
            log(path=self.path, model=model, event="start")
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()

            def chunk(delta, finish=None, usage=None):
                d = {"id": "x", "object": "chat.completion.chunk", "created": 1, "model": model,
                     "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                if usage:
                    d["usage"] = usage
                self.wfile.write(("data: " + json.dumps(d) + "\n\n").encode())
                self.wfile.flush()

            try:
                chunk({"role": "assistant", "content": "pong"})
                t0 = time.time()
                while time.time() - t0 < a.slow:
                    time.sleep(1)
                    chunk({"content": "."})
                chunk({}, "stop", {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4})
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                log(path=self.path, model=model, event="end")
            except (BrokenPipeError, ConnectionResetError):
                log(path=self.path, model=model, event="aborted")

        def log_message(self, *args):
            pass

    http.server.ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()


if __name__ == "__main__":
    main()
