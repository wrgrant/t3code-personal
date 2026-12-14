"""install.sh --dry-run writes nothing, and against the installed runtime the only change left is
the GPU gate's wiring: the gate files, the launcher's gate block and Ollama URL, and models.json's
baseUrl. The model tuning (context, output budget, keep-alive, compaction, thinking map) lives in
this folder already, so installing keeps it.

Run: python3 -B -m unittest discover -s scripts/personal/qwen-local/tests -v
QWEN_RUNTIME is the installed runtime to compare (default ~/.local/opt/ollama-0.40.21-qwen4); the
drift test skips when it isn't there and only ever reads it.
"""
import json, os, re, shutil, subprocess, tempfile, unittest
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent
INSTALL = SRC / "install.sh"
RUNTIME = Path(os.environ.get("QWEN_RUNTIME", Path.home() / ".local/opt/ollama-0.40.21-qwen4"))
TARGETS = ["serve-offline", "pi/pi-qwen", "pi/gpu-gate/gpu-gate.ts", "pi/gpu-gate/gpuq_lease.py",
           "pi/profile/models.json", "pi/profile/settings.json"]

# What install.sh may still change on a runtime that predates the gate.
GATE_FILES = {"pi/gpu-gate/gpu-gate.ts", "pi/gpu-gate/gpuq_lease.py"}
ALLOWED_LINES = {
    "pi/pi-qwen": [
        # The gate block: the Ollama URL it proxies to, and loading it with -e.
        r'^model="\$\{QWEN_MODEL:-qwen4:35b-a3b\}"$', r"^# The profile's models\.json points at", r"^# to Ollama, and it holds",
        r'^if \[ -z "\$\{QWEN_OLLAMA_URL:-\}" \]; then$', r"^    ollama_host=\$\(sed ", r'^    QWEN_OLLAMA_URL="http://',
        r"^fi$", r"^export QWEN_OLLAMA_URL$", r'^gate="\$pi_root/gpu-gate/gpu-gate\.ts"$', r'^if \[ -f "\$gate" \]; then$',
        r'^    set -- -e "\$gate" "\$@"$', r"^else$", r"^    printf 'pi-qwen: %s is missing",
        r'^exec "\$pi_root/node_modules/\.bin/pi" --offline --provider ollama-local --model (qwen4:35b-a3b|"\$model") "\$@"$',
        # t3_record_answer joined Qwen's slim T3 allowlist in the fork after this launcher was installed.
        r"^    t3_tools='mcp__t3-code__orchestrator_capabilities,mcp__t3-code__delegate_task,mcp__t3-code__task_status,"
        r"mcp__t3-code__vault_search(,mcp__t3-code__t3_record_answer)?'$",
    ],
    "pi/profile/models.json": [r'^\s*"baseUrl": "http://(127\.0\.0\.1:11435|gpu-gate-not-loaded\.invalid)/v1",$'],
}


def dry_run(runtime):
    r = subprocess.run(["sh", str(INSTALL), "--runtime", str(runtime), "--dry-run"], capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise AssertionError(r.stderr)
    return r.stdout


def parse(output):
    """{path: (status, [changed lines])} from install.sh --dry-run."""
    files, current = {}, None
    for line in output.splitlines():
        m = re.match(r"^(unchanged|would add|would update) +(\S+)$", line)
        if m:
            current = m.group(2)
            files[current] = (m.group(1), [])
        elif current and line[:1] in "+-" and not line.startswith(("+++", "---")):
            files[current][1].append(line)
    return files


def snapshot(root):
    """Every file install.sh could touch, plus the backups listing: path -> (size, mtime)."""
    out = {}
    for rel in [*TARGETS, "backups"]:
        p = root / rel
        out[rel] = sorted(x.name for x in p.iterdir()) if p.is_dir() else ((p.stat().st_size, p.stat().st_mtime_ns) if p.exists() else None)
    out["pi/gpu-gate"] = (root / "pi/gpu-gate").exists()
    return out


class DryRunTests(unittest.TestCase):
    def test_dry_run_writes_nothing_and_compares_json_by_value(self):
        tmp = Path(tempfile.mkdtemp(prefix="qwen-install-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        (tmp / "pi/profile").mkdir(parents=True)
        (tmp / "pi/node_modules").mkdir()
        (tmp / "ollama").write_text("#!/bin/sh\n")
        (tmp / "ollama").chmod(0o755)
        (tmp / "serve-offline").write_text("#!/bin/sh\nexport OLLAMA_CONTEXT_LENGTH=1\n")
        shutil.copy(SRC / "pi-qwen", tmp / "pi/pi-qwen")
        # The same settings, reformatted: not a change.
        (tmp / "pi/profile/settings.json").write_text(json.dumps(json.loads((SRC / "settings.json").read_text())))
        before = snapshot(tmp)
        files = parse(dry_run(tmp))
        self.assertEqual(snapshot(tmp), before, "--dry-run wrote to the runtime")
        self.assertEqual({k: v[0] for k, v in files.items()}, {
            "serve-offline": "would update", "pi/pi-qwen": "unchanged", "pi/gpu-gate/gpu-gate.ts": "would add",
            "pi/gpu-gate/gpuq_lease.py": "would add", "pi/profile/models.json": "would add",
            "pi/profile/settings.json": "unchanged"})
        self.assertIn("+export OLLAMA_CONTEXT_LENGTH=262144", files["serve-offline"][1])

    def test_installed_runtime_differs_only_by_gate_wiring(self):
        if not (RUNTIME / "ollama").exists() or not (RUNTIME / "pi/node_modules").is_dir():
            self.skipTest(f"no installed runtime at {RUNTIME}")
        before = snapshot(RUNTIME)
        output = dry_run(RUNTIME)
        self.assertEqual(snapshot(RUNTIME), before, "--dry-run wrote to the installed runtime")
        files = parse(output)
        self.assertEqual(set(files), set(TARGETS))
        for path, (status, lines) in files.items():
            if status == "unchanged":
                continue
            if path in GATE_FILES:
                self.assertEqual(status, "would add", output)
                continue
            self.assertIn(path, ALLOWED_LINES, f"install.sh would change {path} beyond the gate wiring:\n{output}")
            stray = [line for line in lines if not any(re.search(p, line[1:]) for p in ALLOWED_LINES[path])]
            self.assertEqual(stray, [], f"{path} differs beyond the gate wiring")
        print(f"\n[dry-run against {RUNTIME}]\n{output}", file=__import__("sys").stderr)


if __name__ == "__main__":
    unittest.main()
