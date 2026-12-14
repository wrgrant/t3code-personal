"""A stand-in for Ollama's OpenAI endpoint: logs each request, answers with a short SSE stream.

  fake_ollama.py PORT LOG [--slow SECONDS] [--script FILE] [--linger SECONDS]
LOG gets JSON lines per request: {"t": epoch, "path", "model", "event", "tool_results": n}, where
event is start, sent (a tool-call reply's [DONE] is out), end or aborted.
--slow streams one chunk a second for that many seconds (for cancel-while-running tests).
--script is a JSON object {"<text in the first user message>": {"bash": CMD, "repeat": N}}: a matching
conversation with fewer than N tool results gets a bash tool call (CMD with {i} = that count), then
"pong". --linger keeps the connection open that long after [DONE], every second request.
"""
import argparse, http.server, json, time


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port", type=int)
    ap.add_argument("log")
    ap.add_argument("--slow", type=float, default=0)
    ap.add_argument("--script")
    ap.add_argument("--linger", type=float, default=0)
    a = ap.parse_args()
    script = json.load(open(a.script)) if a.script else {}
    served = [0]

    def plan(body):
        """The bash command this request should answer with, or None for a plain reply."""
        messages = body.get("messages") or []
        first = next((m for m in messages if m.get("role") == "user"), {})
        content = first.get("content")
        text = content if isinstance(content, str) else json.dumps(content)
        done = sum(1 for m in messages if m.get("role") == "tool")
        for key, rule in script.items():
            if key in text and done < rule.get("repeat", 1):
                return rule["bash"].replace("{i}", str(done)), done
        return None, done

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
            bash, done = plan(body)
            served[0] += 1
            linger = a.linger if served[0] % 2 == 0 else 0
            log(path=self.path, model=model, event="start", tool_results=done)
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
                if bash is not None:
                    call = {"index": 0, "id": f"call_{done}", "type": "function",
                            "function": {"name": "bash", "arguments": json.dumps({"command": bash})}}
                    chunk({"role": "assistant", "content": None, "tool_calls": [call]})
                    chunk({}, "tool_calls", {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4})
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                    log(path=self.path, model=model, event="sent", tool_results=done)
                    time.sleep(linger)
                    log(path=self.path, model=model, event="end", tool_results=done)
                    return
                chunk({"role": "assistant", "content": "pong"})
                t0 = time.time()
                while time.time() - t0 < a.slow:
                    time.sleep(1)
                    chunk({"content": "."})
                chunk({}, "stop", {"prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4})
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
                log(path=self.path, model=model, event="end", tool_results=done)
            except (BrokenPipeError, ConnectionResetError):
                log(path=self.path, model=model, event="aborted")

        def log_message(self, *args):
            pass

    http.server.ThreadingHTTPServer(("127.0.0.1", a.port), H).serve_forever()


if __name__ == "__main__":
    main()
