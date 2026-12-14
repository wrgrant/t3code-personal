#!/bin/sh
# Installs the Qwen Local profile from this folder into the local Ollama + Pi runtime.
# Every file it replaces is copied to <runtime>/backups/<timestamp>/ first.
#   install.sh [--runtime DIR] [--restart-ollama] [--dry-run]
# --restart-ollama stops the server listening on 127.0.0.1:11435 and starts serve-offline,
# which a context-length change needs. Pi picks up the profile on its next start.
# --dry-run writes nothing: it lists each file as unchanged, would add or would update, with a
# diff against the installed copy. JSON files compare by value, so formatting is never a change.
set -eu
src=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
runtime="$HOME/.local/opt/ollama-0.40.21-qwen4"
restart=0
dry=0
while [ $# -gt 0 ]; do
    case "$1" in
        --runtime) runtime=$2; shift 2 ;;
        --restart-ollama) restart=1; shift ;;
        --dry-run) dry=1; shift ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
[ -x "$runtime/ollama" ] || { echo "No Ollama runtime at $runtime" >&2; exit 1; }
[ -d "$runtime/pi/node_modules" ] || { echo "No Pi install at $runtime/pi" >&2; exit 1; }

canon_json() { python3 -c 'import json, sys; print(json.dumps(json.load(open(sys.argv[1])), indent=2, sort_keys=True))' "$1"; }
same() { # source, installed copy
    [ -f "$2" ] || return 1
    cmp -s "$1" "$2" && return 0
    case "$1" in *.json) [ "$(canon_json "$1")" = "$(canon_json "$2")" ] ;; *) return 1 ;; esac
}
show_diff() { # source, installed copy, label
    case "$1" in
        *.json)
            tmp=$(mktemp -d)
            canon_json "$2" > "$tmp/installed"
            canon_json "$1" > "$tmp/source"
            diff -u -L "installed $3" -L "install.sh $3" "$tmp/installed" "$tmp/source" || true
            rm -r "$tmp" ;;
        *) diff -u -L "installed $3" -L "install.sh $3" "$2" "$1" || true ;;
    esac
}

backup="$runtime/backups/$(date +%Y%m%d-%H%M%S)"
[ "$dry" = 1 ] || mkdir -p "$backup/pi/profile" "$backup/pi/gpu-gate" "$runtime/pi/gpu-gate"
install_file() { # source, destination relative to the runtime, mode
    if same "$src/$1" "$runtime/$2"; then echo "unchanged  $2"; return; fi
    if [ "$dry" = 1 ]; then
        if [ -f "$runtime/$2" ]; then
            echo "would update $2"
            show_diff "$src/$1" "$runtime/$2" "$2"
        else
            echo "would add  $2"
        fi
        return
    fi
    if [ -f "$runtime/$2" ]; then
        cp -p "$runtime/$2" "$backup/$2"
    fi
    cp "$src/$1" "$runtime/$2"
    chmod "$3" "$runtime/$2"
    echo "installed  $2"
}
install_file serve-offline serve-offline 755
install_file pi-qwen pi/pi-qwen 755
install_file gpu-gate.ts pi/gpu-gate/gpu-gate.ts 644
install_file gpuq_lease.py pi/gpu-gate/gpuq_lease.py 755
install_file models.json pi/profile/models.json 644
install_file settings.json pi/profile/settings.json 600
if [ "$dry" = 1 ]; then
    [ "$restart" = 0 ] || echo "would restart Ollama on 127.0.0.1:11435"
    exit 0
fi
if [ -z "$(find "$backup" -type f)" ]; then
    rm -r "$backup"
else
    echo "backup     $backup"
fi

if [ "$restart" = 1 ]; then
    pid=$(lsof -nP -t -iTCP@127.0.0.1:11435 -sTCP:LISTEN 2>/dev/null || true)
    if [ -n "$pid" ]; then
        kill "$pid"
        while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
    fi
    nohup "$runtime/serve-offline" >> "$runtime/serve.log" 2>&1 &
    i=0
    until curl -fsS --max-time 2 http://127.0.0.1:11435/api/version >/dev/null 2>&1; do
        i=$((i + 1)); [ $i -lt 50 ] || { echo "Ollama did not come back; see $runtime/serve.log" >&2; exit 1; }
        sleep 0.2
    done
    echo "restarted  Ollama on 127.0.0.1:11435"
fi
