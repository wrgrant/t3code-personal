#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-fetch -- Build tooling run by hand on William's Mac.
// Publishes the phone app's JavaScript as a signed over-the-air update (README: phoneBuild).
//
//   scripts/personal/phone/publish-update [--message "what changed"]
//   scripts/personal/phone/publish-update --rollback     phones go back to their build's own JS
//   scripts/personal/phone/publish-update --check <manifest URL> [--runtime <version>]
//
// It bundles this checkout's apps/mobile (expo export), signs the manifest with the private key
// named in ~/.appstoreconnect/t3personal-phone.json, and writes it where the fork server's
// /api/personal/updates route reads (~/.t3/userdata/personal/phone-updates). Phones pick it up on
// their next launch and run it on the one after. It refuses an update whose fingerprint matches no
// TestFlight build: that JavaScript needs a native build (build-testflight) first.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ASSETS_ROUTE,
  contentTypeFor,
  currentFile,
  manifestResponse,
  md5Hex,
  parseMultipart,
  sha256Base64Url,
  signatureHeader,
  updateDir,
  verifySignatureHeader,
  type ManifestAsset,
  type UpdateManifest,
} from "../../../apps/server/src/personal/phoneUpdates/format.ts";
import {
  REPO_ROOT,
  STORE_ROOT,
  parseArgs,
  phoneEnv,
  readBuilds,
  readSettings,
  resolveRuntimeVersion,
  resolveUpdatesUrl,
  run,
  writeFileAtomic,
} from "./lib.ts";

const MOBILE_DIR = NodePath.join(REPO_ROOT, "apps/mobile");
const CERTIFICATE = NodePath.join(MOBILE_DIR, "src/personal/updates/code-signing-certificate.crt");
const KEEP_UPDATES = 5;

const flags = parseArgs(process.argv.slice(2));
const log = (line: string) => console.log(`publish-update: ${line}`);

async function main() {
  const check = flags.get("check");
  if (typeof check === "string") return checkServed(check, flagString("runtime"));
  if (check !== undefined) {
    throw new Error("--check needs the manifest URL: --check <manifest URL> [--runtime <version>]");
  }

  const settings = readSettings();
  const builds = readBuilds();
  const updatesUrl = flagString("updates-url") ?? builds.at(-1)?.updatesUrl ?? resolveUpdatesUrl();
  const env = phoneEnv(settings, updatesUrl);
  if (!NodeFS.existsSync(NodePath.join(REPO_ROOT, ".env"))) {
    throw new Error("Missing the repo-root .env (copy .env.example): T3 Connect needs it.");
  }

  const runtime = resolveRuntimeVersion(MOBILE_DIR, env);
  const built = builds.filter((build) => build.runtimeVersion === runtime);
  if (built.length === 0 && flags.get("force") !== true) {
    const known = builds.map((build) => `build ${build.buildNumber}: ${build.runtimeVersion}`);
    throw new Error(
      `No TestFlight build has runtime ${runtime}, so no phone would take this update. ` +
        `The native side changed: run build-testflight. Known builds: ${known.join(", ") || "none"}.`,
    );
  }
  log(
    `runtime ${runtime} (${built.map((build) => `build ${build.buildNumber}`).join(", ") || "forced"})`,
  );
  const privateKey = NodeFS.readFileSync(settings.updatesSigningKey, "utf8");

  if (flags.get("rollback") === true) return rollback(runtime, privateKey);

  const started = Date.now();
  const exportDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-phone-update-"));
  try {
    log("bundling (expo export)…");
    run("pnpm", ["exec", "expo", "export", "--platform", "ios", "--output-dir", exportDir], {
      cwd: MOBILE_DIR,
      env,
    });
    const expoClient = JSON.parse(
      run("pnpm", ["exec", "expo", "config", "--type", "public", "--json"], {
        cwd: MOBILE_DIR,
        env,
      }),
    ) as unknown;
    const id = publish(runtime, exportDir, expoClient, updatesUrl, privateKey);
    await selfCheck(runtime, id);
    log(`published ${id} in ${Math.round((Date.now() - started) / 1000)} s`);
    log("phones download it on their next launch and run it on the one after.");
  } finally {
    NodeFS.rmSync(exportDir, { recursive: true, force: true });
  }
}

function flagString(name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

interface ExportMetadata {
  readonly fileMetadata: {
    readonly ios: {
      readonly bundle: string;
      readonly assets: ReadonlyArray<{ readonly path: string; readonly ext: string }>;
    };
  };
}

function publish(
  runtime: string,
  exportDir: string,
  expoClient: unknown,
  updatesUrl: string,
  privateKey: string,
): string {
  const metadata = JSON.parse(
    NodeFS.readFileSync(NodePath.join(exportDir, "metadata.json"), "utf8"),
  ) as ExportMetadata;
  const id = NodeCrypto.randomUUID();
  const dir = updateDir(STORE_ROOT, runtime, id);
  const assetsDir = NodePath.join(dir, "assets");
  NodeFS.mkdirSync(assetsDir, { recursive: true });
  const origin = new URL(updatesUrl).origin;

  const addAsset = (relativePath: string, fileExtension: string, contentType?: string) => {
    const bytes = NodeFS.readFileSync(NodePath.join(exportDir, relativePath));
    const key = md5Hex(bytes);
    const file = `${key}${fileExtension}`;
    NodeFS.writeFileSync(NodePath.join(assetsDir, file), bytes);
    return {
      hash: sha256Base64Url(bytes),
      key,
      contentType: contentType ?? contentTypeFor(file),
      fileExtension,
      url: `${origin}${ASSETS_ROUTE}/${runtime}/${id}/${file}`,
    } satisfies ManifestAsset;
  };

  const ios = metadata.fileMetadata.ios;
  const manifest: UpdateManifest = {
    id,
    createdAt: new Date().toISOString(),
    runtimeVersion: runtime,
    launchAsset: addAsset(ios.bundle, ".bundle", "application/javascript"),
    assets: ios.assets.map((asset) => addAsset(asset.path, `.${asset.ext}`)),
    metadata: {},
    extra: {
      expoClient,
      personal: { message: flagString("message") ?? "", commit: gitHead() },
    },
  };
  const body = JSON.stringify(manifest);
  NodeFS.writeFileSync(NodePath.join(dir, "manifest.json"), body);
  NodeFS.writeFileSync(NodePath.join(dir, "manifest.sig"), signatureHeader(body, privateKey));
  writeFileAtomic(currentFile(STORE_ROOT, runtime), JSON.stringify({ kind: "update", id }));
  prune(runtime, id);
  log(`${manifest.assets.length + 1} files, ${Math.round(dirBytes(assetsDir) / 1024 / 1024)} MB`);
  return id;
}

function rollback(runtime: string, privateKey: string) {
  const dir = NodePath.join(STORE_ROOT, runtime, "rollback");
  const directive = JSON.stringify({
    type: "rollBackToEmbedded",
    parameters: { commitTime: new Date().toISOString() },
  });
  writeFileAtomic(NodePath.join(dir, "directive.json"), directive);
  writeFileAtomic(NodePath.join(dir, "directive.sig"), signatureHeader(directive, privateKey));
  writeFileAtomic(currentFile(STORE_ROOT, runtime), JSON.stringify({ kind: "rollback" }));
  log(`runtime ${runtime} rolls back to its build's own JavaScript on the next launch.`);
}

/** Keeps the newest few updates per runtime; a phone mid-download of an older one retries. */
function prune(runtime: string, keep: string) {
  const runtimeDir = NodePath.join(STORE_ROOT, runtime);
  const updates = NodeFS.readdirSync(runtimeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "rollback" && entry.name !== keep)
    .map((entry) => ({
      name: entry.name,
      at: NodeFS.statSync(NodePath.join(runtimeDir, entry.name)).mtimeMs,
    }))
    .toSorted((a, b) => b.at - a.at);
  for (const old of updates.slice(KEEP_UPDATES - 1)) {
    NodeFS.rmSync(NodePath.join(runtimeDir, old.name), { recursive: true, force: true });
  }
}

/** Reads the update back the way the server serves it and checks it as the phone would. */
async function selfCheck(runtime: string, id: string) {
  const response = await manifestResponse(
    STORE_ROOT,
    { "expo-platform": "ios", "expo-runtime-version": runtime, "expo-current-update-id": "none" },
    undefined,
    "check",
  );
  const parts = parseMultipart(String(response.body), "check");
  verifyManifest(parts.manifest?.body, parts.manifest?.signature, id);
  const manifest = JSON.parse(parts.manifest!.body) as UpdateManifest;
  for (const asset of [manifest.launchAsset, ...manifest.assets]) {
    const file = NodePath.join(
      updateDir(STORE_ROOT, runtime, id),
      "assets",
      `${asset.key}${asset.fileExtension}`,
    );
    if (sha256Base64Url(NodeFS.readFileSync(file)) !== asset.hash) {
      throw new Error(`asset ${asset.key} doesn't match its hash`);
    }
  }
  log("signature and asset hashes check out against the app's certificate.");
}

function verifyManifest(body: string | undefined, signature: string | undefined, id?: string) {
  if (!body || !signature) throw new Error("no signed manifest served");
  const certificate = NodeFS.readFileSync(CERTIFICATE, "utf8");
  if (!verifySignatureHeader(body, signature, certificate)) {
    throw new Error("the manifest's signature doesn't verify against the app's certificate");
  }
  if (id !== undefined && (JSON.parse(body) as UpdateManifest).id !== id) {
    throw new Error("the server serves a different update");
  }
}

/** `--check <url>`: fetch the manifest over HTTP like a phone, verify it and its launch asset. */
async function checkServed(manifestUrl: string, runtimeFlag: string | undefined) {
  const runtime = runtimeFlag ?? readBuilds().at(-1)?.runtimeVersion;
  if (!runtime) throw new Error("pass --runtime: no build is recorded");
  const response = await fetch(manifestUrl, {
    headers: {
      "expo-platform": "ios",
      "expo-runtime-version": runtime,
      "expo-protocol-version": "1",
      "expo-expect-signature": 'sig, keyid="main", alg="rsa-v1_5-sha256"',
      accept: "multipart/mixed,application/expo+json,application/json",
    },
  });
  log(`GET ${manifestUrl} (runtime ${runtime}) -> ${response.status}`);
  if (response.status === 204) return log("no update for this runtime.");
  const boundary = /boundary=([^;]+)/.exec(response.headers.get("content-type") ?? "")?.[1];
  if (!response.ok || !boundary) throw new Error(`unexpected response: ${response.status}`);
  const parts = parseMultipart(await response.text(), boundary);
  verifyManifest(parts.manifest?.body, parts.manifest?.signature);
  const manifest = JSON.parse(parts.manifest!.body) as UpdateManifest & {
    extra: { personal?: { message?: string; commit?: string } };
  };
  log(`signature OK: update ${manifest.id}, created ${manifest.createdAt}`);
  log(
    `message "${manifest.extra.personal?.message ?? ""}", commit ${manifest.extra.personal?.commit ?? "?"}`,
  );
  // The asset from the server checked, which may not be the one the manifest names yet.
  const assetUrl = new URL(new URL(manifest.launchAsset.url).pathname, manifestUrl);
  const launch = await fetch(assetUrl);
  const bytes = new Uint8Array(await launch.arrayBuffer());
  if (sha256Base64Url(bytes) !== manifest.launchAsset.hash)
    throw new Error(`launch asset hash mismatch (GET ${assetUrl.href} -> ${launch.status})`);
  log(`launch asset ${launch.status}, ${Math.round(bytes.byteLength / 1024)} KB, hash OK`);
}

function gitHead(): string {
  try {
    return run("git", ["rev-parse", "--short=10", "HEAD"], { cwd: REPO_ROOT }).trim();
  } catch {
    return "unknown";
  }
}

function dirBytes(dir: string): number {
  return NodeFS.readdirSync(dir).reduce(
    (total, file) => total + NodeFS.statSync(NodePath.join(dir, file)).size,
    0,
  );
}

main().catch((error: unknown) => {
  console.error(`publish-update: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
