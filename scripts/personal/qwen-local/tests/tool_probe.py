"""A bash tool Pi runs under the gate: records what it sees, then does its own gpuq work.

  tool_probe.py OUT MODE
OUT gets one JSON line: when the tool started and ended, the llm jobs in $GPUQ_HOME/jobs at that
moment, the gpuq variables in its environment, and how its own gpuq calls went.
MODE attached: one attached render (`gpuq.py run`).
MODE nested: an attached render, which must not wait on an outer llm grant, then a detached
`gpuq.py add`, which returns a job id without waiting.
"""
import json, os, subprocess, sys, time
from pathlib import Path

GPUQ_VARS = ("QWEN_GPUQ_LEASE", "GPUQ_JOB", "GPUQ_OLLAMA_TARGET", "GPUQ_OFF", "QWEN_GPUQ_KIND",
             "QWEN_GPUQ_PRIORITY", "QWEN_GPUQ_PEAK_GB", "GPUQ_HOME")
RENDER = ["--kind", "podcast-render", "--priority", "0", "--owner", "tool", "--peak", "1"]


def llm_jobs():
    out = []
    for path in (Path(os.environ["GPUQ_HOME"]) / "jobs").glob("*.json"):
        try:
            job = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if job.get("kind") == "llm":
            out.append({"id": job.get("id"), "status": job.get("status"), "owner": job.get("owner")})
    return out


def gpuq(*args, timeout=None):
    t0 = time.time()
    try:
        r = subprocess.run([sys.executable, os.environ["GPUQ_PY"], *args], capture_output=True, text=True, timeout=timeout)
        rc, out, err = r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired as e:
        rc, out, err = "timeout", e.stdout or "", e.stderr or ""
    return {"rc": rc, "s": round(time.time() - t0, 2), "out": str(out)[-300:], "err": str(err)[-300:]}


def main():
    out, mode = sys.argv[1], sys.argv[2]
    rec = {"t_start": time.time(), "llm_jobs": llm_jobs(), "env": {k: os.environ.get(k) for k in GPUQ_VARS}}
    if mode == "attached":
        rec["attached"] = gpuq("run", *RENDER, "--", "true")
    else:
        rec["attached"] = gpuq("run", *RENDER, "--", "true", timeout=20)
        rec["detached"] = gpuq("add", *RENDER, "--", "true", timeout=20)
    rec["t_end"] = time.time()
    with open(out, "a") as f:
        f.write(json.dumps(rec) + "\n")


main()
