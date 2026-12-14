#!/usr/bin/env python3
"""gpuq_lease: one strict GPU-queue reservation for a local Qwen run (client side of gpuq).

gpu-gate.ts (the Pi extension the pi-qwen launcher loads) runs this for each run that needs the
GPU. It speaks JSON lines on stdout and never runs inference itself.

  gpuq_lease.py acquire [--kind llm] [--priority 2] [--peak 32] [--owner NAME] [--timeout S]
      Reuse an inherited reservation (QWEN_GPUQ_LEASE, then GPUQ_JOB) when it validates, else
      submit an attached job whose client is this process and wait for the grant.
      Events: {"event":"reuse","id"} then exit 0;
              {"event":"submitted","id","target"}, {"event":"waiting","reason"} (on change),
              {"event":"granted","id"}, then hold the slot until stdin closes or reads "release";
              {"event":"error","reason"} then exit 3. Every error leaves no queued or running job.
  gpuq_lease.py finish ID --client PID
      Finish a granted job whose client is PID (the gate's fallback when the helper is stopped).
  gpuq_lease.py check ID [--kind llm]
      Validate a reservation for reuse by this process tree; prints reuse or error, exit 0 or 3.

Unlike gpuq.hold(), this never runs on when the queue is unavailable: a missing dispatcher, a
refused or vanished job, a timeout or a grant that fails validation is an error. A grant counts
only when $GPUQ_HOME/jobs/<id>.json exists, is running, has the expected kind and belongs to this
caller (new grant: client_pid is this process; inherited: its owner tag, client_pid or pid is an
ancestor of this process).

Env: GPUQ_PY (path to gpuq.py), GPUQ_HOME (queue state, read by gpuq), GPUQ_OLLAMA_TARGET
(port/model, passed through to gpuq.submit), QWEN_GPUQ_DISPATCHER_GRACE_S (default 15).
"""
import argparse, importlib.util, json, os, signal, subprocess, sys, threading, time
from pathlib import Path

DEFAULT_GPUQ = Path.home() / "Documents/My vault/scripts/gpu-queue/gpuq.py"
OWNER_PREFIX = "qwen@"


def emit(**event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def fail(reason):
    emit(event="error", reason=reason)
    sys.exit(3)


def load_gpuq():
    path = Path(os.environ.get("GPUQ_PY") or DEFAULT_GPUQ)
    if not path.is_file():
        fail(f"gpuq not found at {path}")
    spec = importlib.util.spec_from_file_location("gpuq", path)
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
    except Exception as e:  # noqa: BLE001
        fail(f"gpuq failed to load: {e}")
    return mod


def ancestors(pid=None):
    """PIDs from this process's parent up to launchd."""
    out = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True).stdout
    parent = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2:
            parent[int(parts[0])] = int(parts[1])
    chain, cur = [], parent.get(pid or os.getpid())
    while cur and cur not in chain and cur > 1:
        chain.append(cur)
        cur = parent.get(cur)
    return chain


def owner_pid(owner):
    if isinstance(owner, str) and owner.startswith(OWNER_PREFIX):
        try:
            return int(owner[len(OWNER_PREFIX):].split(":")[0])
        except ValueError:
            return None
    return None


def validate_inherited(gpuq, jid, kind):
    """Why an inherited reservation can't be reused, or None when it can."""
    job = gpuq.read(gpuq.JOBS / f"{jid}.json")
    if job is None:
        return f"inherited reservation {jid} is not in the queue (finished or cancelled)"
    if job.get("status") != "running":
        return f"inherited reservation {jid} is {job.get('status')}, not running"
    if job.get("kind") != kind:
        return f"inherited reservation {jid} is kind {job.get('kind')!r}, not {kind!r}"
    mine = set(ancestors())
    holders = {owner_pid(job.get("owner")), job.get("client_pid"), job.get("pid")} - {None}
    if not holders & mine:
        return f"inherited reservation {jid} belongs to another process tree"
    return None


def dispatcher_up(gpuq, stale_s):
    """gpuq.dispatcher_alive(), plus: not a zombie and a heartbeat newer than stale_s.
    A dispatcher started by another client's ensure_dispatcher() stays a zombie after it dies
    until that client exits, and kill(pid, 0) still succeeds on a zombie."""
    if not gpuq.dispatcher_alive():
        return False
    d = gpuq.read(gpuq.Q / "dispatcher.json") or {}
    if time.time() - d.get("ts", 0) > stale_s:
        return False
    stat = subprocess.run(["ps", "-o", "stat=", "-p", str(d.get("pid"))], capture_output=True, text=True).stdout.strip()
    return bool(stat) and not stat.startswith("Z")


def wait_reason(gpuq, job):
    jobs = [j for j in (gpuq.read(p) for p in gpuq.JOBS.glob("*.json")) if j and j.get("id") != job["id"]]
    running = [j for j in jobs if j.get("status") == "running"]
    if running:
        r = running[0]
        return f"{r.get('kind') or r.get('owner')} (p{r.get('priority')}) running"
    ahead = [j for j in jobs if j.get("status") == "queued" and gpuq.order(j) < gpuq.order(job)]
    if ahead:
        return f"{len(ahead)} job{'s' if len(ahead) > 1 else ''} ahead in the queue"
    try:
        return gpuq.wait_reason(job)
    except Exception:  # noqa: BLE001
        return "queued"


def acquire(gpuq, a):
    inherited = os.environ.get("QWEN_GPUQ_LEASE") or os.environ.get("GPUQ_JOB")
    if inherited:
        why = validate_inherited(gpuq, inherited, a.kind)
        if why:
            fail(why + "; refusing to start inference without a valid reservation")
        emit(event="reuse", id=inherited)
        return

    state = {"id": None, "granted": False, "done": False}
    lock = threading.Lock()

    def end(status):
        with lock:
            if state["done"] or not state["id"]:
                state["done"] = True
                return
            state["done"] = True
            try:
                gpuq.finish(state["id"], status, 0 if status == "done" else None)
            except Exception:  # noqa: BLE001
                pass

    def on_signal(_sig, _frame):
        end("done" if state["granted"] else "cancelled")
        os._exit(0)

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGHUP, on_signal)

    # stdin closing (the gate released, or its Pi process died) ends the reservation at any stage.
    def watch_stdin():
        for line in sys.stdin:
            if line.strip() == "release":
                break
        end("done" if state["granted"] else "cancelled")
        os._exit(0)

    threading.Thread(target=watch_stdin, daemon=True).start()

    try:
        job = gpuq.submit(None, a.owner, a.kind, a.priority, a.est, client_pid=os.getpid(), peak_gb=a.peak)
    except Exception as e:  # noqa: BLE001
        fail(f"could not join the GPU queue ({e})")
    state["id"] = job["id"]
    emit(event="submitted", id=job["id"], target=os.environ.get("GPUQ_OLLAMA_TARGET"))
    path, t0, said, dead_since = gpuq.JOBS / f"{job['id']}.json", time.time(), None, None
    grace = float(os.environ.get("QWEN_GPUQ_DISPATCHER_GRACE_S", 15))
    stale_s = float(os.environ.get("QWEN_GPUQ_DISPATCHER_STALE_S", 20))
    while True:
        j = gpuq.read(path)
        if j is None:
            done = gpuq.read(gpuq.DONE / f"{job['id']}.json") or {}
            state["done"] = True
            fail(f"GPU queue dropped the reservation ({done.get('status') or 'removed'})")
        if j.get("status") == "running":
            break
        if dispatcher_up(gpuq, stale_s):
            dead_since = None
        else:
            dead_since = dead_since or time.time()
            if time.time() - dead_since >= grace:
                end("cancelled")
                fail("GPU queue dispatcher is not running; no reservation, inference blocked")
        if a.timeout and time.time() - t0 >= a.timeout:
            reason = wait_reason(gpuq, j)
            end("cancelled")
            fail(f"gave up after waiting {int(time.time() - t0)} s for the GPU ({reason})")
        reason = wait_reason(gpuq, j)
        if reason != said:
            emit(event="waiting", id=job["id"], reason=reason)
            said = reason
        time.sleep(a.poll)

    j = gpuq.read(path) or {}
    problem = None
    if j.get("status") != "running":
        problem = f"grant for {job['id']} is {j.get('status')}, not running"
    elif j.get("kind") != a.kind:
        problem = f"grant for {job['id']} is kind {j.get('kind')!r}, not {a.kind!r}"
    elif j.get("client_pid") != os.getpid():
        problem = f"grant for {job['id']} belongs to pid {j.get('client_pid')}, not this lease"
    if problem:
        end("cancelled")
        fail(problem + "; inference blocked")
    state["granted"] = True
    emit(event="granted", id=job["id"], waited_s=int(time.time() - t0))
    # Hold the slot. If gpuq ends the job (cancel, guard), say so and exit; the gate stops inference.
    while True:
        time.sleep(a.poll)
        cur = gpuq.read(path)
        if cur is None or cur.get("status") != "running":
            done = gpuq.read(gpuq.DONE / f"{job['id']}.json") or {}
            state["done"] = True
            emit(event="revoked", id=job["id"], status=(cur or done).get("status") or "removed")
            os._exit(4)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("acquire")
    s.add_argument("--kind", default="llm")
    s.add_argument("--priority", type=int, choices=[0, 1, 2], default=2)
    s.add_argument("--peak", type=float, default=32)
    s.add_argument("--est", type=float)
    s.add_argument("--owner", default=f"{OWNER_PREFIX}{os.getppid()}")
    s.add_argument("--timeout", type=float, default=0, help="seconds; 0 waits as long as it takes")
    s.add_argument("--poll", type=float, default=1.0)
    f = sub.add_parser("finish")
    f.add_argument("id")
    f.add_argument("--client", type=int, required=True)
    c = sub.add_parser("check")
    c.add_argument("id")
    c.add_argument("--kind", default="llm")
    a = ap.parse_args()
    gpuq = load_gpuq()
    if a.cmd == "finish":
        job = gpuq.read(gpuq.JOBS / f"{a.id}.json")
        if job and job.get("client_pid") == a.client:
            gpuq.finish(a.id, "done", 0)
        return
    if a.cmd == "check":
        why = validate_inherited(gpuq, a.id, a.kind)
        if why:
            fail(why)
        emit(event="reuse", id=a.id)
        return
    acquire(gpuq, a)


if __name__ == "__main__":
    main()
