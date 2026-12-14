"""Isolated tests for Qwen's GPU queue client: gpuq_lease.py, gpu-gate.ts and the pi-qwen launcher.

Run: python3 -B -m unittest discover -s scripts/personal/qwen-local/tests -v

Nothing here touches ~/llm/queue or the real Ollama. Each test gets a temporary GPUQ_HOME with
its own gpuq dispatcher (a copy of gpuq.py whose submit also logs GPUQ_OLLAMA_TARGET), a fake
Ollama on a free port, and a staged runtime (pi-qwen + profile + gate) that reuses the installed
Pi's node_modules read-only. Env:
  GPUQ_PY_SOURCE  gpuq.py to test against (default: the vault copy)
  PI_NODE_MODULES Pi install to borrow (default: ~/.local/opt/ollama-0.40.21-qwen4/pi/node_modules)
"""
import json, os, pty, queue, select, shutil, signal, socket, statistics, subprocess, sys, tempfile, threading, time, unittest
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = HERE.parent
GPUQ_SOURCE = Path(os.environ.get("GPUQ_PY_SOURCE", Path.home() / "Documents/My vault/scripts/gpu-queue/gpuq.py"))
PI_NODE_MODULES = Path(os.environ.get("PI_NODE_MODULES", Path.home() / ".local/opt/ollama-0.40.21-qwen4/pi/node_modules"))
MODEL = "qwen4:35b-a3b"
TEST_CONFIG = {
    # Experiments always have room, nothing yields to the mouse, the guard never fires: the
    # queue's ordering is the only thing under test.
    "present_max_peak_gb": 100000, "reserve_gb": -100000, "yield_on_input_s": 0, "yield_on_scroll_s": 0,
    "yield_on_zoom": False, "guard_free_pct": 0, "guard_free_pct_present": 0, "guard_swap_growth_gb": 100000,
    "wake_url": None,
}
REAL_DISPATCHER = Path.home() / "llm/queue/dispatcher.json"
# gpuq b316a2fc and later refuse synchronous heavy work under an llm grant or a Qwen lease; vault
# main lets it run unqueued under GPUQ_JOB and makes it wait under QWEN_GPUQ_LEASE.
GUARDED = "_check_nested" in GPUQ_SOURCE.read_text()
RACE_ITERATIONS = int(os.environ.get("QWEN_RACE_ITERATIONS", 50))
# Prepended to the test copy of gpuq: without GPUQ_HOME it would act on the real ~/llm/queue.
GUARD = 'import os as _os\nif not _os.environ.get("GPUQ_HOME"):\n    raise SystemExit("test gpuq refused: GPUQ_HOME is not set")\n'


def _pid_of(text):
    try:
        return json.loads(text).get("pid") if text else None
    except ValueError:
        return None


SHIM = """
# --- test shim: record what each submit saw in GPUQ_OLLAMA_TARGET ---
_real_submit = submit
def submit(*args, **kwargs):
    with open(Q / "targets.log", "a") as f:
        f.write(json.dumps({"target": os.environ.get("GPUQ_OLLAMA_TARGET"), "kind": kwargs.get("kind", args[2] if len(args) > 2 else None)}) + "\\n")
    return _real_submit(*args, **kwargs)
"""


def line_queue(stream):
    """Lines from a pipe via a reader thread. select() on a buffered pipe misses lines that
    arrived in the same chunk as the previous one, so tests never poll the fd directly."""
    q = getattr(stream, "_test_lines", None)
    if q is None:
        q = queue.Queue()

        def pump():
            for line in iter(stream.readline, ""):
                q.put(line)
            q.put(None)

        threading.Thread(target=pump, daemon=True).start()
        stream._test_lines = q
    return q


def ts(stamp):
    """gpuq's job stamps: `started` and `ended` have second precision, `submitted` milliseconds."""
    return datetime.fromisoformat(stamp).timestamp()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_for(predicate, timeout=30, step=0.2, what="condition"):
    t0 = time.time()
    while time.time() - t0 < timeout:
        value = predicate()
        if value:
            return value
        time.sleep(step)
    raise AssertionError(f"timed out waiting for {what}")


REAL_QUEUE = Path.home() / "llm/queue"
LAUNCH_AGENTS = Path.home() / "Library/LaunchAgents"
TEST_MARKERS = ("podcast-render", "qwen@", "qwen-gpuq-")
_before = {}


def _launch_agents():
    return {p.name: p.stat().st_mtime for p in LAUNCH_AGENTS.iterdir()} if LAUNCH_AGENTS.exists() else {}


def _real_queue_test_records():
    """Records in the real queue that only a test could have written."""
    hits = []
    for path in [REAL_QUEUE / "history.jsonl", *REAL_QUEUE.glob("jobs/*.json"), *REAL_QUEUE.glob("done/*.json")]:
        try:
            text = path.read_text(errors="ignore")
        except OSError:
            continue
        hits += [f"{path.name}: {m}" for m in TEST_MARKERS if m in text]
    return hits


def setUpModule():
    _before.update(agents=_launch_agents(), records=_real_queue_test_records(),
                   dispatcher=_pid_of(REAL_DISPATCHER.read_text()) if REAL_DISPATCHER.exists() else None)
    print(f"\n[isolation] gpuq under test: {GPUQ_SOURCE}\n[isolation] real dispatcher pid before: {_before['dispatcher']}", file=sys.stderr)


def tearDownModule():
    after = _pid_of(REAL_DISPATCHER.read_text()) if REAL_DISPATCHER.exists() else None
    print(f"[isolation] real dispatcher pid after: {after}", file=sys.stderr)
    problems = []
    if after != _before["dispatcher"]:
        problems.append(f"real dispatcher pid changed {_before['dispatcher']} -> {after}")
    if _launch_agents() != _before["agents"]:
        problems.append("~/Library/LaunchAgents changed")
    new = sorted(set(_real_queue_test_records()) - set(_before["records"]))
    if new:
        problems.append(f"test records in ~/llm/queue: {new}")
    strays = subprocess.run(["pgrep", "-fl", "qwen-gpuq-[a-z0-9_]{8}"], capture_output=True, text=True).stdout.strip()
    if strays:
        problems.append(f"stray processes: {strays}")
    leftovers = list(Path(tempfile.gettempdir()).glob("qwen-gpuq-*"))
    if leftovers:
        problems.append(f"temp state left: {leftovers}")
    print("[isolation] " + ("; ".join(problems) if problems else "clean: no strays, no temp state, real queue and LaunchAgents untouched"), file=sys.stderr)
    if problems:
        raise AssertionError("; ".join(problems))


class QueueFixture(unittest.TestCase):
    """A private gpuq (state, dispatcher) plus helpers to hold and release a render."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="qwen-gpuq-"))
        self.q = self.tmp / "queue"
        self.q.mkdir()
        (self.q / "config.json").write_text(json.dumps(TEST_CONFIG))
        self.gpuq = self.tmp / "gpuq.py"
        self.gpuq.write_text(GUARD + GPUQ_SOURCE.read_text() + SHIM)
        self.real_dispatcher = REAL_DISPATCHER.read_text() if REAL_DISPATCHER.exists() else None
        self.real_pid = _pid_of(self.real_dispatcher)
        self.env = {k: v for k, v in os.environ.items() if k not in ("GPUQ_JOB", "QWEN_GPUQ_LEASE", "GPUQ_OFF", "QWEN_GPUQ")}
        home = self.tmp / "home"
        home.mkdir()
        # A disposable HOME too: nothing a subprocess does can resolve ~/llm/queue or ~/Library.
        self.env.update(HOME=str(home), GPUQ_HOME=str(self.q), GPUQ_PY=str(self.gpuq), QWEN_GPUQ_DISPATCHER_GRACE_S="2")
        self.procs = []

    def tearDown(self):
        for p in self.procs:
            if p.poll() is None:
                p.kill()
                p.wait()
        self.kill_dispatcher()
        # Last line of defence: nothing from this test may outlive it.
        out = subprocess.run(["pgrep", "-f", str(self.tmp)], capture_output=True, text=True).stdout.split()
        for pid in out:
            try:
                os.kill(int(pid), signal.SIGKILL)
            except OSError:
                pass
        shutil.rmtree(self.tmp, ignore_errors=True)
        now = REAL_DISPATCHER.read_text() if REAL_DISPATCHER.exists() else None
        self.assertEqual(_pid_of(now), self.real_pid, "a test touched the real queue's dispatcher")

    def spawn(self, args, **kw):
        kw.setdefault("env", self.env)
        p = subprocess.Popen(args, **kw)
        self.procs.append(p)
        return p

    def dispatcher_pid(self):
        try:
            return json.loads((self.q / "dispatcher.json").read_text()).get("pid")
        except (OSError, ValueError):
            return None

    def kill_dispatcher(self):
        pid = self.dispatcher_pid()
        if pid and pid > 0:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass

    def jobs(self):
        out = []
        for p in (self.q / "jobs").glob("*.json"):
            try:
                out.append(json.loads(p.read_text()))
            except (OSError, ValueError):
                pass
        return out

    def done(self):
        return [json.loads(p.read_text()) for p in (self.q / "done").glob("*.json")] if (self.q / "done").exists() else []

    def targets(self):
        log = self.q / "targets.log"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def hold_render(self, priority=0):
        """A podcast render holding the GPU until release_render()."""
        flag = self.tmp / f"release-render-{priority}"
        p = self.spawn([sys.executable, str(self.gpuq), "run", "--kind", "podcast-render", "--priority", str(priority),
                        "--owner", "podcast", "--peak", "40", "--", "sh", "-c", f'while [ ! -f "{flag}" ]; do sleep 0.1; done'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        wait_for(lambda: any(j["kind"] == "podcast-render" and j["status"] == "running" for j in self.jobs()), what="render to run")
        return p, flag

    def release_render(self, render):
        p, flag = render
        flag.touch()
        p.wait(timeout=20)
        return time.time()

    def assert_queue_clean(self, timeout=15):
        wait_for(lambda: not any(j["kind"] == "llm" for j in self.jobs()), timeout=timeout, what="llm job to leave the queue")


class LeaseTests(QueueFixture):
    """gpuq_lease.py against a real dispatcher on temporary state."""

    def lease(self, *extra, env=None):
        return self.spawn([sys.executable, str(SRC / "gpuq_lease.py"), "acquire", "--poll", "0.2", *extra],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env or self.env)

    def events(self, p, until, timeout=30):
        seen, t0 = [], time.time()
        lines = line_queue(p.stdout)
        while time.time() - t0 < timeout:
            try:
                line = lines.get(timeout=0.5)
            except queue.Empty:
                continue
            if line is None:
                break
            seen.append(json.loads(line))
            if seen[-1]["event"] in until:
                return seen
        raise AssertionError(f"no {until} event; saw {seen}")

    def test_render_blocks_lease_until_released_and_target_is_passed(self):
        render = self.hold_render(priority=0)
        p = self.lease(env={**self.env, "GPUQ_OLLAMA_TARGET": f"11435/{MODEL}"})
        seen = self.events(p, {"waiting"})
        self.assertEqual(seen[-1]["reason"], "podcast-render (p0) running")
        time.sleep(2)
        self.assertEqual([j["status"] for j in self.jobs() if j["kind"] == "llm"], ["queued"])
        released = self.release_render(render)
        granted = self.events(p, {"granted"})[-1]
        self.assertGreaterEqual(time.time(), released)
        job = next(j for j in self.jobs() if j["id"] == granted["id"])
        self.assertEqual((job["status"], job["kind"], job["priority"], job["peak_gb_est"], job["client_pid"]), ("running", "llm", 2, 32.0, p.pid))
        self.assertIn({"target": f"11435/{MODEL}", "kind": "llm"}, self.targets())
        p.stdin.write("release\n")
        p.stdin.flush()
        p.wait(timeout=10)
        self.assert_queue_clean()
        self.assertEqual(next(d for d in self.done() if d["id"] == granted["id"])["status"], "done")

    def test_heavy_work_under_a_qwen_lease(self):
        """A tool env that still carried QWEN_GPUQ_LEASE. The gate never gives tools one (see
        ToolCallTests); this pins down what gpuq does if something else does."""
        p = self.lease()
        lease_id = self.events(p, {"granted"})[-1]["id"]
        env = {**self.env, "QWEN_GPUQ_LEASE": lease_id}
        render = [sys.executable, str(self.gpuq), "run", "--kind", "podcast-render", "--priority", "0", "--owner", "tool",
                  "--peak", "1", "--", "true"]
        attached = self.spawn(render, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            _, err = attached.communicate(timeout=10)
        except subprocess.TimeoutExpired:
            err = None
        if GUARDED:
            self.assertIsNotNone(err, "an attached heavy wait under a Qwen lease must exit at once")
            self.assertNotEqual(attached.returncode, 0)
            self.assertIn("heavy tool inside Qwen lease", err)
        else:
            self.assertIsNone(err, "vault main has no guard: the attached render waits behind the lease")
            attached.kill()
            attached.wait()
        t0 = time.time()
        add = subprocess.run([sys.executable, str(self.gpuq), "add", *render[3:-2], "--", "true"], env=env,
                             capture_output=True, text=True, timeout=10)
        self.assertEqual(add.returncode, 0, add.stderr)
        self.assertLess(time.time() - t0, 10)
        job_id = add.stdout.strip().splitlines()[-1]
        p.stdin.write("release\n")
        p.stdin.flush()
        p.wait(timeout=10)
        wait_for(lambda: any(d["id"] == job_id and d["status"] == "done" for d in self.done()), what="detached render")
        lease_rec = next(d for d in self.done() if d["id"] == lease_id)
        render_rec = next(d for d in self.done() if d["id"] == job_id)
        self.assertGreaterEqual(ts(render_rec["started"]), ts(lease_rec["ended"]))
        # A stale lease id (the grant already released) still blocks synchronous heavy work on guarded gpuq.
        stale = subprocess.run(render, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(stale.returncode != 0, GUARDED, stale.stderr)

    def test_p1_render_also_blocks(self):
        render = self.hold_render(priority=1)
        p = self.lease()
        self.assertEqual(self.events(p, {"waiting"})[-1]["reason"], "podcast-render (p1) running")
        self.release_render(render)
        self.events(p, {"granted"})
        p.stdin.close()
        p.wait(timeout=10)
        self.assert_queue_clean()

    def test_cancel_while_waiting_withdraws(self):
        for how in ("stdin", "sigterm", "sigkill"):
            with self.subTest(how=how):
                render = self.hold_render()
                p = self.lease()
                jid = self.events(p, {"waiting"})[0]["id"]
                if how == "stdin":
                    p.stdin.close()
                elif how == "sigterm":
                    p.send_signal(signal.SIGTERM)
                else:
                    p.kill()  # the dispatcher reaps a queued job whose client died
                p.wait(timeout=10)
                self.assert_queue_clean()
                self.assertEqual(next(d for d in self.done() if d["id"] == jid)["status"], "cancelled")
                self.release_render(render)

    def test_cancel_while_running_releases(self):
        for how in ("stdin", "sigterm", "sigkill"):
            with self.subTest(how=how):
                p = self.lease()
                jid = self.events(p, {"granted"})[-1]["id"]
                if how == "stdin":
                    p.stdin.close()
                elif how == "sigterm":
                    p.send_signal(signal.SIGTERM)
                else:
                    p.kill()  # the dispatcher marks a running job whose client died as lost
                p.wait(timeout=10)
                self.assert_queue_clean()
                self.assertIn(next(d for d in self.done() if d["id"] == jid)["status"], {"done", "lost"})

    def test_dispatcher_dies_mid_wait(self):
        render = self.hold_render()
        p = self.lease()
        jid = self.events(p, {"waiting"})[0]["id"]
        self.kill_dispatcher()
        err = self.events(p, {"error"}, timeout=20)[-1]
        self.assertIn("dispatcher is not running", err["reason"])
        self.assertEqual(p.wait(timeout=10), 3)
        self.assertFalse(any(j["id"] == jid for j in self.jobs()))
        self.assertEqual(next(d for d in self.done() if d["id"] == jid)["status"], "cancelled")
        self.release_render(render)

    def test_timeout_withdraws(self):
        render = self.hold_render()
        p = self.lease("--timeout", "2")
        err = self.events(p, {"error"})[-1]
        self.assertIn("gave up after waiting", err["reason"])
        self.assertIn("podcast-render (p0) running", err["reason"])
        self.assertEqual(p.wait(timeout=10), 3)
        self.assert_queue_clean()
        self.release_render(render)

    def test_queue_unavailable_is_an_error(self):
        for name, env in (("no gpuq", {**self.env, "GPUQ_PY": str(self.tmp / "missing.py")}),
                          ("unwritable state", {**self.env, "GPUQ_HOME": "/dev/null/queue"})):
            with self.subTest(name):
                p = self.lease(env=env)
                self.assertEqual(self.events(p, {"error"})[-1]["event"], "error")
                self.assertEqual(p.wait(timeout=10), 3)

    def test_inherited_reservation_is_validated(self):
        lease = [sys.executable, str(SRC / "gpuq_lease.py"), "acquire"]

        def under(kind):
            """Run the lease helper inside a job gpuq granted (its parent is the job's client)."""
            p = self.spawn([sys.executable, str(self.gpuq), "run", "--kind", kind, "--priority", "2", "--", *lease],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL, text=True)
            out, _ = p.communicate(timeout=30)
            return json.loads(out.strip().splitlines()[-1])

        reuse = under("llm")
        self.assertEqual(reuse["event"], "reuse")
        self.assertEqual([d["kind"] for d in self.done()], ["llm"], "reuse must not double-book")
        self.assertIn("kind 'videogen', not 'llm'", under("videogen")["reason"])
        p = self.lease(env={**self.env, "GPUQ_JOB": "0000-000000-dead"})
        self.assertIn("not in the queue", self.events(p, {"error"})[-1]["reason"])
        # A running llm job held by a process outside this helper's ancestry.
        flag = self.tmp / "release-llm"
        holder = self.spawn([sys.executable, str(self.gpuq), "run", "--kind", "llm", "--priority", "2", "--",
                             "sh", "-c", f'while [ ! -f "{flag}" ]; do sleep 0.1; done'],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        held = wait_for(lambda: next((j for j in self.jobs() if j["kind"] == "llm" and j["status"] == "running"), None), what="llm holder")
        for var in ("GPUQ_JOB", "QWEN_GPUQ_LEASE"):
            p = self.lease(env={**self.env, var: held["id"]})
            self.assertIn("belongs to another process tree", self.events(p, {"error"})[-1]["reason"])
        flag.touch()
        holder.wait(timeout=20)
        self.assert_queue_clean()


class LauncherFixture(QueueFixture):
    """A staged runtime: the fork's pi-qwen, profile and gate, Pi borrowed read-only, a fake Ollama."""

    def setUp(self):
        super().setUp()
        if not (PI_NODE_MODULES / ".bin/pi").exists():
            self.skipTest(f"no Pi install at {PI_NODE_MODULES}")
        self.port = free_port()
        rt = self.tmp / "rt"
        (rt / "pi/profile").mkdir(parents=True)
        (rt / "pi/gpu-gate").mkdir()
        (rt / "pi/node_modules").symlink_to(PI_NODE_MODULES)
        (rt / "serve-offline").write_text(f"#!/bin/sh\nexport OLLAMA_HOST=127.0.0.1:{self.port}\n")
        shutil.copy(SRC / "pi-qwen", rt / "pi/pi-qwen")
        shutil.copy(SRC / "models.json", rt / "pi/profile/models.json")
        shutil.copy(SRC / "settings.json", rt / "pi/profile/settings.json")
        shutil.copy(SRC / "gpu-gate.ts", rt / "pi/gpu-gate/gpu-gate.ts")
        shutil.copy(SRC / "gpuq_lease.py", rt / "pi/gpu-gate/gpuq_lease.py")
        self.rt = rt
        self.launcher = str(rt / "pi/pi-qwen")
        self.ollama_log = self.tmp / "ollama.jsonl"
        self.start_ollama()

    def start_ollama(self, slow=0, script=None, linger=0):
        extra = []
        if script is not None:
            path = self.tmp / "ollama-script.json"
            path.write_text(json.dumps(script))
            extra = ["--script", str(path), "--linger", str(linger)]
        self.ollama = self.spawn([sys.executable, str(HERE / "fake_ollama.py"), str(self.port), str(self.ollama_log), "--slow", str(slow), *extra])
        wait_for(lambda: socket.socket().connect_ex(("127.0.0.1", self.port)) == 0, what="fake ollama")

    def requests(self, event="start"):
        if not self.ollama_log.exists():
            return []
        return [r for r in map(json.loads, self.ollama_log.read_text().splitlines()) if r["event"] == event]

    def run_qwen(self, *args, env=None, **kw):
        return self.spawn([self.launcher, *args], env=env or self.env, cwd=self.tmp, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **kw)


class LauncherTests(LauncherFixture):
    def test_batch_waits_behind_render_then_runs(self):
        render = self.hold_render(priority=0)
        p = self.run_qwen("-p", "ping")
        wait_for(lambda: any(j["kind"] == "llm" and j["status"] == "queued" for j in self.jobs()), what="queued llm")
        time.sleep(3)
        self.assertEqual(self.requests(), [], "no inference while the render holds the GPU")
        released = self.release_render(render)
        out, err = p.communicate(timeout=60)
        self.assertEqual(p.returncode, 0, err)
        self.assertIn("pong", out)
        self.assertIn("gpu-queue: Waiting for GPU: podcast-render (p0) running", err)
        reqs = self.requests()
        self.assertEqual(len(reqs), 1)
        self.assertGreaterEqual(reqs[0]["t"], released)
        self.assertEqual(reqs[0]["model"], MODEL)
        self.assertIn({"target": f"{self.port}/{MODEL}", "kind": "llm"}, self.targets())
        self.assert_queue_clean()
        self.assertEqual([d["status"] for d in self.done() if d["kind"] == "llm"], ["done"])

    def test_ctrl_c_while_waiting(self):
        render = self.hold_render()
        p = self.run_qwen("-p", "ping")
        wait_for(lambda: any(j["kind"] == "llm" for j in self.jobs()), what="queued llm")
        p.send_signal(signal.SIGINT)
        p.communicate(timeout=20)
        self.assert_queue_clean()
        self.assertEqual(self.requests(), [])
        self.assertEqual([d["status"] for d in self.done() if d["kind"] == "llm"], ["cancelled"])
        self.release_render(render)

    def test_ctrl_c_while_running(self):
        self.ollama.kill()
        self.ollama.wait()
        self.start_ollama(slow=60)
        p = self.run_qwen("-p", "ping")
        wait_for(lambda: self.requests(), what="inference to start")
        self.assertEqual([j["status"] for j in self.jobs() if j["kind"] == "llm"], ["running"])
        p.send_signal(signal.SIGINT)
        p.communicate(timeout=20)
        self.assert_queue_clean()
        wait_for(lambda: self.requests("aborted"), what="Ollama stream to be cut", timeout=10)
        self.assertIn([d["status"] for d in self.done() if d["kind"] == "llm"], (["done"], ["cancelled"], ["lost"]))

    def test_dispatcher_dies_while_batch_waits(self):
        render = self.hold_render()
        p = self.run_qwen("-p", "ping")
        wait_for(lambda: any(j["kind"] == "llm" for j in self.jobs()), what="queued llm")
        self.kill_dispatcher()
        out, err = p.communicate(timeout=60)
        self.assertIn("GPU queue: GPU queue dispatcher is not running; no reservation, inference blocked", err)
        self.assertNotIn("pong", out)
        self.assertEqual(self.requests(), [])
        self.assertFalse(any(j["kind"] == "llm" for j in self.jobs()))
        self.release_render(render)

    def test_queue_unavailable_blocks_inference(self):
        p = self.run_qwen("-p", "ping", env={**self.env, "GPUQ_PY": str(self.tmp / "missing.py")})
        out, err = p.communicate(timeout=60)
        self.assertIn("GPU queue: gpuq not found", err)
        self.assertNotIn("pong", out)
        self.assertEqual(self.requests(), [])

    def test_pi_without_the_gate_cannot_reach_ollama(self):
        env = {**self.env, "PI_CODING_AGENT_DIR": str(self.rt / "pi/profile")}
        p = self.spawn([str(self.rt / "pi/node_modules/.bin/pi"), "--offline", "--provider", "ollama-local", "--model", MODEL, "-p", "ping"],
                       env=env, cwd=self.tmp, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = p.communicate(timeout=60)
        self.assertNotIn("pong", out)
        self.assertEqual(self.requests(), [])

    def test_light_commands_never_touch_the_queue(self):
        env = {**self.env, "GPUQ_HOME": str(self.tmp / "absent-queue"), "GPUQ_PY": str(self.tmp / "missing.py")}
        render = self.hold_render()
        for args in (["--version"], ["--help"], ["--list-models"]):
            with self.subTest(args=args):
                t0 = time.time()
                p = self.run_qwen(*args, env=env)
                out, err = p.communicate(timeout=60)
                self.assertEqual(p.returncode, 0, err)
                self.assertLess(time.time() - t0, 30)
                self.assertNotIn("gpu-queue", err)
        self.assertFalse((self.tmp / "absent-queue").exists())
        self.assertEqual(self.requests(), [])
        self.release_render(render)

    def test_nested_run_reuses_the_granted_job(self):
        p = self.spawn([sys.executable, str(self.gpuq), "run", "--kind", "llm", "--priority", "2", "--peak", "32", "--",
                        self.launcher, "-p", "ping"], env=self.env, cwd=self.tmp, stdin=subprocess.DEVNULL,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = p.communicate(timeout=60)
        self.assertEqual(p.returncode, 0, err)
        self.assertIn("pong", out)
        self.assertEqual(len(self.requests()), 1)
        self.assertEqual(len([d for d in self.done() if d["kind"] == "llm"]), 1, "one reservation, not two")
        self.assertEqual(self.targets(), [], "the nested launcher submitted nothing of its own")

    def test_invalid_inherited_job_is_refused(self):
        p = self.run_qwen("-p", "ping", env={**self.env, "GPUQ_JOB": "1214-000000-dead"})
        out, err = p.communicate(timeout=60)
        self.assertIn("inherited reservation 1214-000000-dead is not in the queue", err)
        self.assertEqual(self.requests(), [])
        self.assertEqual(self.jobs(), [])

    def test_interactive_tui_is_not_queued(self):
        render = self.hold_render()
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(self.tmp)
            os.execve(self.launcher, [self.launcher], {**self.env, "TERM": "xterm-256color", "COLUMNS": "100", "LINES": "30"})
        try:
            buf = b""

            def pump():
                nonlocal buf
                while select.select([fd], [], [], 0.1)[0]:
                    try:
                        buf += os.read(fd, 65536)
                    except OSError:
                        break
                return buf

            wait_for(lambda: len(pump()) > 200, timeout=40, what="TUI to draw")
            time.sleep(2)
            pump()
            os.write(fd, b"ping")
            time.sleep(0.5)
            os.write(fd, b"\r")
            wait_for(lambda: pump() and self.requests(), timeout=40, what="TUI request to reach Ollama")
            self.assertFalse(any(j["kind"] == "llm" for j in self.jobs()), "live TUI use must not queue")
            self.assertTrue(any(j["kind"] == "podcast-render" and j["status"] == "running" for j in self.jobs()))
        finally:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            os.close(fd)
        self.assertNotIn(b"Waiting for GPU", buf)
        self.release_render(render)


class ToolCallTests(LauncherFixture):
    """A gate-owned grant goes back to the queue before every tool call and is acquired again for
    the next model request; a caller-owned grant (gpuq.py run, a script's hold()) stays."""

    def probe(self, mode):
        return f"{sys.executable} {HERE / 'tool_probe.py'} {self.tmp / 'probe.jsonl'} {mode}"

    def probes(self):
        path = self.tmp / "probe.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def restart_ollama(self, script, linger=0):
        self.ollama.kill()
        self.ollama.wait()
        self.start_ollama(script=script, linger=linger)

    def test_release_before_every_tool_then_requeue(self):
        """The stream-boundary race, RACE_ITERATIONS times in one run. Every second response holds
        its connection open 0.3 s after [DONE]. Each tool first snapshots $GPUQ_HOME/jobs, then
        takes an attached render of its own."""
        n = RACE_ITERATIONS
        self.restart_ollama({"race": {"bash": self.probe("attached"), "repeat": n}}, linger=0.3)
        p = self.run_qwen("-p", "race")
        out, err = p.communicate(timeout=60 + 15 * n)
        self.assertEqual(p.returncode, 0, err[-2000:])
        self.assertIn("pong", out)
        probes = self.probes()
        self.assertEqual(len(probes), n)
        sent = {r["tool_results"]: r["t"] for r in self.requests("sent")}
        starts = {r["tool_results"]: r["t"] for r in self.requests("start")}
        for i, rec in enumerate(probes):
            self.assertEqual(rec["llm_jobs"], [], f"tool {i} started while an llm job was still queued or running")
            self.assertGreaterEqual(rec["t_start"], sent[i], f"tool {i} started before its model response was out")
            self.assertEqual(rec["attached"]["rc"], 0, rec)
            self.assertEqual(rec["env"]["GPUQ_HOME"], str(self.q))
            self.assertEqual({k: v for k, v in rec["env"].items() if k != "GPUQ_HOME" and v}, {},
                             f"tool {i} env carries gpuq state")
            self.assertGreaterEqual(starts[i + 1], rec["t_end"], f"model request {i + 1} started before tool {i} ended")
        # The job records agree: llm grant i ends, render i is granted and ends, llm grant i+1 is submitted.
        done = sorted(self.done(), key=lambda d: d["submitted"])
        llm = [d for d in done if d["kind"] == "llm"]
        renders = [d for d in done if d["kind"] == "podcast-render"]
        self.assertEqual((len(llm), len(renders)), (n + 1, n))
        self.assertEqual({d["status"] for d in llm + renders}, {"done"})
        for i, r in enumerate(renders):
            self.assertGreaterEqual(ts(r["started"]), ts(llm[i]["ended"]))
            self.assertGreaterEqual(ts(llm[i + 1]["submitted"]), ts(r["ended"]))
        self.assert_queue_clean()
        release = [probes[i]["t_start"] - sent[i] for i in range(n)]
        requeue = [starts[i + 1] - probes[i]["t_end"] for i in range(n)]
        render_wait = [probes[i]["attached"]["s"] for i in range(n)]
        q = lambda xs: f"median {statistics.median(xs):.2f} s, p90 {sorted(xs)[int(0.9 * (len(xs) - 1))]:.2f} s, max {max(xs):.2f} s"
        print(f"\n[cost] {n} tool calls. [DONE] sent -> tool start (release confirmed): {q(release)}. "
              f"Tool's attached render, submit -> exit: {q(render_wait)}. Tool end -> next model request (re-acquire): {q(requeue)}",
              file=sys.stderr)

    def test_parent_waits_on_a_qwen_child_thread(self):
        started, child_done = self.tmp / "started", self.tmp / "child-done"
        wait = f"touch {started}; while [ ! -f {child_done} ]; do sleep 0.1; done; echo child finished"
        self.restart_ollama({"parent-wait": {"bash": wait, "repeat": 1}})
        parent = self.run_qwen("-p", "parent-wait")
        wait_for(started.exists, timeout=60, what="the parent's tool to start")
        self.assertEqual([j for j in self.jobs() if j["kind"] == "llm"], [], "the parent holds nothing while its tool waits")
        # T3 starts a child thread as its own pi-qwen process, not a descendant of the parent.
        child = self.run_qwen("-p", "child-ping")
        out, err = child.communicate(timeout=60)
        self.assertEqual(child.returncode, 0, err)
        self.assertIn("pong", out)
        child_done.touch()
        out, err = parent.communicate(timeout=60)
        self.assertEqual(parent.returncode, 0, err)
        self.assertIn("pong", out)
        self.assert_queue_clean()
        self.assertEqual([d["status"] for d in self.done() if d["kind"] == "llm"], ["done"] * 3)

    def test_caller_owned_grant_is_kept_and_nested_heavy_work_never_waits(self):
        """trial.py's shape: an outer llm grant around Pi. The gate reuses it, never releases it, and a
        tool's attached heavy wait does not wait on it; a detached add returns an id at once."""
        self.restart_ollama({"caller-heavy": {"bash": self.probe("nested"), "repeat": 1}})
        p = self.spawn([sys.executable, str(self.gpuq), "run", "--kind", "llm", "--priority", "2", "--owner", "trial",
                        "--peak", "32", "--", self.launcher, "-p", "caller-heavy"],
                       cwd=self.tmp, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = p.communicate(timeout=120)
        self.assertEqual(p.returncode, 0, err[-2000:])
        self.assertIn("pong", out)
        [rec] = self.probes()
        [held] = rec["llm_jobs"]
        self.assertEqual((held["status"], held["owner"]), ("running", "trial"), "the gate never releases a caller's grant")
        self.assertEqual(rec["env"]["GPUQ_JOB"], held["id"])
        attached, detached = rec["attached"], rec["detached"]
        self.assertNotEqual(attached["rc"], "timeout", attached)
        self.assertLess(attached["s"], 10)
        if GUARDED:
            self.assertNotEqual(attached["rc"], 0, attached)
            self.assertIn("gpuq:", attached["err"])
        else:
            self.assertEqual(attached["rc"], 0, "vault main: hold() returns at once under GPUQ_JOB, unqueued")
        self.assertEqual(detached["rc"], 0, detached)
        self.assertLess(detached["s"], 10)
        job_id = detached["out"].strip().splitlines()[-1]
        llm = [d for d in self.done() if d["kind"] == "llm"]
        self.assertEqual([d["id"] for d in llm], [held["id"]], "one llm grant: the caller's, reused")
        wait_for(lambda: any(d["id"] == job_id and d["status"] == "done" for d in self.done()), what="detached render")
        render = next(d for d in self.done() if d["id"] == job_id)
        self.assertGreaterEqual(ts(render["started"]), ts(llm[0]["ended"]))


class RpcTests(LauncherFixture):
    """The T3 path: pi-qwen --mode rpc, driven the way T3's Pi adapter drives it."""

    def setUp(self):
        super().setUp()
        self.pi = self.spawn([self.launcher, "--mode", "rpc"], env=self.env, cwd=self.tmp, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.out = []

    def send(self, record):
        self.pi.stdin.write(json.dumps(record) + "\n")
        self.pi.stdin.flush()

    def read_until(self, match, timeout=60):
        t0 = time.time()
        lines = line_queue(self.pi.stdout)
        while time.time() - t0 < timeout:
            try:
                line = lines.get(timeout=0.5)
            except queue.Empty:
                continue
            if line is None:
                break
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            self.out.append(rec)
            if match(rec):
                return rec
        raise AssertionError(f"no matching RPC record; last: {self.out[-5:]}")

    def statuses(self):
        return [r.get("statusText") for r in self.out if r.get("type") == "extension_ui_request" and r.get("method") == "setStatus" and r.get("statusKey") == "gpu-queue"]

    def test_turn_waits_with_status_then_abort_withdraws_then_idle_holds_nothing(self):
        render = self.hold_render()
        time.sleep(1)
        self.assertEqual([j for j in self.jobs() if j["kind"] == "llm"], [], "an idle session holds no reservation")
        self.send({"id": "p1", "type": "prompt", "message": "ping"})
        status = self.read_until(lambda r: r.get("method") == "setStatus" and r.get("statusKey") == "gpu-queue" and r.get("statusText"))
        self.assertEqual(status["statusText"], "Waiting for GPU: podcast-render (p0) running")
        self.assertEqual([j["status"] for j in self.jobs() if j["kind"] == "llm"], ["queued"])
        self.send({"id": "a1", "type": "abort"})
        self.read_until(lambda r: r.get("type") == "agent_settled" or (r.get("type") == "response" and r.get("id") == "a1"))
        self.assert_queue_clean()
        self.assertEqual(self.requests(), [])
        self.assertEqual([d["status"] for d in self.done() if d["kind"] == "llm"], ["cancelled"])
        # Next turn after the render: granted, runs, and the slot is free again once the turn ends.
        self.release_render(render)
        self.send({"id": "p2", "type": "prompt", "message": "ping again"})
        self.read_until(lambda r: r.get("type") == "agent_settled", timeout=60)
        self.assertEqual(len(self.requests()), 1)
        self.assert_queue_clean(timeout=5)
        time.sleep(3)
        self.assertEqual([j for j in self.jobs() if j["kind"] == "llm"], [], "no reservation between turns")
        self.assertIn(None, self.statuses(), "the wait status is cleared")

    def test_turn_error_when_dispatcher_dies(self):
        render = self.hold_render()
        self.send({"id": "p1", "type": "prompt", "message": "ping"})
        self.read_until(lambda r: r.get("method") == "setStatus" and r.get("statusText"))
        self.kill_dispatcher()
        rec = self.read_until(lambda r: "dispatcher is not running" in json.dumps(r), timeout=60)
        self.assertIn("GPU queue:", json.dumps(rec))
        self.read_until(lambda r: r.get("type") == "agent_settled", timeout=30)
        self.assertEqual(self.requests(), [])
        self.assertFalse(any(j["kind"] == "llm" for j in self.jobs()))
        self.release_render(render)


if __name__ == "__main__":
    unittest.main()
