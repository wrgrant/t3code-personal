// Personal fork: on macOS, launch dev Electron through disclaim-spawn so the app bundle, not the
// node/launchd supervisor, owns its privacy permissions. Without this, dictation gets no microphone.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const scriptDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const sourcePath = NodePath.join(scriptDir, "disclaim-spawn.c");
const helperPath = NodePath.resolve(scriptDir, "..", "..", ".electron-runtime", "disclaim-spawn");

function ensureHelper() {
  const fresh =
    NodeFS.existsSync(helperPath) &&
    NodeFS.statSync(helperPath).mtimeMs >= NodeFS.statSync(sourcePath).mtimeMs;
  if (fresh) return true;
  NodeFS.mkdirSync(NodePath.dirname(helperPath), { recursive: true });
  const result = NodeChildProcess.spawnSync("cc", ["-O2", "-o", helperPath, sourcePath], {
    stdio: "inherit",
  });
  return result.status === 0;
}

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone dev script has no Effect runtime.
export function withPersonalLaunch(command, platform = NodeOS.platform()) {
  if (platform !== "darwin" || !ensureHelper()) return command;
  return { electronPath: helperPath, args: [command.electronPath, ...command.args] };
}
