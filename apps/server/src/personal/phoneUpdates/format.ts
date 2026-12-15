/**
 * The phone's self-hosted over-the-air updates (README: phoneBuild): the Expo Updates protocol v1
 * format and on-disk store that the server route serves and the publish script writes. Store
 * layout: <runtime>/current.json, <runtime>/<updateId>/{manifest.json,manifest.sig,assets/}.
 */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Shared with scripts/personal/phone, which run as plain Node.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const UPDATES_ROUTE = "/api/personal/updates";
export const MANIFEST_ROUTE = `${UPDATES_ROUTE}/manifest`;
export const ASSETS_ROUTE = `${UPDATES_ROUTE}/assets`;
export const KEY_ID = "main";
export const SIGNING_ALGORITHM = "rsa-v1_5-sha256";

const RUNTIME_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const UPDATE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_PATTERN = /^[A-Za-z0-9_-]{1,128}(\.[A-Za-z0-9]{1,16})?$/;

export interface ManifestAsset {
  readonly hash: string;
  readonly key: string;
  readonly contentType: string;
  readonly fileExtension: string;
  readonly url: string;
}

export interface UpdateManifest {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ManifestAsset;
  readonly assets: ReadonlyArray<ManifestAsset>;
  readonly metadata: Record<string, string>;
  readonly extra: { readonly expoClient: unknown; readonly personal?: unknown };
}

export type CurrentPointer =
  | { readonly kind: "update"; readonly id: string }
  | { readonly kind: "rollback" };

export interface BuildRecord {
  readonly buildNumber: number;
  readonly runtimeVersion: string;
  readonly updatesUrl: string;
  readonly commit: string;
  readonly builtAt: string;
}

export const isRuntimeVersion = (value: string) => RUNTIME_PATTERN.test(value);
export const isUpdateId = (value: string) => UPDATE_ID_PATTERN.test(value);
export const isAssetFile = (value: string) => FILE_PATTERN.test(value);

export const runtimeDir = (root: string, runtime: string) => NodePath.join(root, runtime);
export const updateDir = (root: string, runtime: string, id: string) =>
  NodePath.join(root, runtime, id);
export const currentFile = (root: string, runtime: string) =>
  NodePath.join(root, runtime, "current.json");
export const buildsFile = (root: string) => NodePath.join(root, "builds.json");

/** The store's root under the server's state directory. */
export const storeRoot = (stateDir: string) =>
  NodePath.join(stateDir, "personal", "phone-updates", "ios");

/** Expo's asset hash: SHA-256, base64url without padding. */
export function sha256Base64Url(bytes: Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(bytes).digest("base64url");
}

export function md5Hex(bytes: Uint8Array): string {
  return NodeCrypto.createHash("md5").update(bytes).digest("hex");
}

/** An `expo-signature` value: `sig="<base64 RSA-SHA256>", keyid="main"` (a structured-field dictionary). */
export function signatureHeader(body: string, privateKeyPem: string): string {
  const signer = NodeCrypto.createSign("RSA-SHA256");
  signer.update(body, "utf8");
  return `sig="${signer.sign(privateKeyPem, "base64")}", keyid="${KEY_ID}"`;
}

/** Checks an `expo-signature` value against the app's embedded certificate, as the phone does. */
export function verifySignatureHeader(body: string, header: string, certificatePem: string) {
  const sig = /(?:^|,\s*)sig="([^"]+)"/.exec(header)?.[1];
  const keyid = /(?:^|,\s*)keyid="([^"]+)"/.exec(header)?.[1];
  if (!sig || keyid !== KEY_ID) return false;
  const verifier = NodeCrypto.createVerify("RSA-SHA256");
  verifier.update(body, "utf8");
  return verifier.verify(certificatePem, sig, "base64");
}

export interface MultipartPart {
  readonly name: "manifest" | "directive" | "extensions";
  readonly body: string;
  readonly signature?: string;
}

/** A multipart/mixed body as expo-updates parses it. */
export function multipartBody(parts: ReadonlyArray<MultipartPart>, boundary: string): string {
  const lines: Array<string> = [];
  for (const part of parts) {
    lines.push(`--${boundary}`);
    lines.push("content-type: application/json; charset=utf-8");
    lines.push(`content-disposition: form-data; name="${part.name}"`);
    if (part.signature) lines.push(`expo-signature: ${part.signature}`);
    lines.push("", part.body);
  }
  lines.push(`--${boundary}--`, "");
  return lines.join("\r\n");
}

/** Splits a multipart/mixed body back into named parts (for checks and tests). */
export function parseMultipart(
  body: string,
  boundary: string,
): Record<string, { readonly body: string; readonly signature: string | undefined }> {
  const parts: Record<string, { body: string; signature: string | undefined }> = {};
  for (const chunk of body.split(`--${boundary}`)) {
    const separator = chunk.indexOf("\r\n\r\n");
    if (separator < 0) continue;
    const head = chunk.slice(0, separator);
    const name = /name="([^"]+)"/.exec(head)?.[1];
    if (!name) continue;
    const signature = /expo-signature: (.+)/i.exec(head)?.[1]?.trim();
    parts[name] = { body: chunk.slice(separator + 4).replace(/\r\n$/, ""), signature };
  }
  return parts;
}

const CONTENT_TYPES: Record<string, string> = {
  ".bundle": "application/javascript",
  ".hbc": "application/javascript",
  ".js": "application/javascript",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".lottie": "application/zip",
};

export const contentTypeFor = (fileName: string) =>
  CONTENT_TYPES[NodePath.extname(fileName).toLowerCase()] ?? "application/octet-stream";

const PROTOCOL_HEADERS = {
  "expo-protocol-version": "1",
  "expo-sfv-version": "0",
  "cache-control": "private, max-age=0",
} as const;

export interface UpdatesResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: string | Uint8Array;
}

const text = (status: number, body: string): UpdatesResponse => ({
  status,
  headers: { "content-type": "text/plain; charset=utf-8", ...PROTOCOL_HEADERS },
  body,
});

const noUpdate = (): UpdatesResponse => ({
  status: 204,
  headers: { ...PROTOCOL_HEADERS },
  body: "",
});

async function readOptional(file: string): Promise<string | null> {
  try {
    return await NodeFSP.readFile(file, "utf8");
  } catch {
    return null;
  }
}

export async function readCurrent(root: string, runtime: string): Promise<CurrentPointer | null> {
  const raw = await readOptional(currentFile(root, runtime));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as CurrentPointer;
    if (parsed.kind === "rollback") return parsed;
    if (parsed.kind === "update" && isUpdateId(parsed.id)) return parsed;
  } catch {
    // A torn or hand-edited pointer serves nothing rather than something wrong.
  }
  return null;
}

/**
 * GET the manifest: what this runtime's phones should run. `headers` are lower-cased request
 * headers; the query may stand in for them (`?runtime-version=…&platform=ios`) for manual checks.
 */
export async function manifestResponse(
  root: string,
  headers: Readonly<Record<string, string | undefined>>,
  query: URLSearchParams = new URLSearchParams(),
  boundary = `t3personal-${Date.now().toString(36)}`,
): Promise<UpdatesResponse> {
  const platform = headers["expo-platform"] ?? query.get("platform");
  const runtime = headers["expo-runtime-version"] ?? query.get("runtime-version");
  if (platform !== "ios") return text(400, "Only the iOS app takes these updates.");
  if (!runtime || !isRuntimeVersion(runtime)) return text(400, "Missing or bad runtime version.");

  const current = await readCurrent(root, runtime);
  if (current === null) return noUpdate();
  const currentId = headers["expo-current-update-id"];
  const embeddedId = headers["expo-embedded-update-id"];

  if (current.kind === "rollback") {
    // Already on the embedded bundle: nothing to roll back.
    if (currentId !== undefined && currentId === embeddedId) return noUpdate();
    const dir = NodePath.join(runtimeDir(root, runtime), "rollback");
    const directive = await readOptional(NodePath.join(dir, "directive.json"));
    const signature = await readOptional(NodePath.join(dir, "directive.sig"));
    if (directive === null || signature === null) return noUpdate();
    return multipart(boundary, [
      { name: "directive", body: directive, signature: signature.trim() },
    ]);
  }

  if (currentId === current.id) return noUpdate();
  const dir = updateDir(root, runtime, current.id);
  const manifest = await readOptional(NodePath.join(dir, "manifest.json"));
  const signature = await readOptional(NodePath.join(dir, "manifest.sig"));
  if (manifest === null || signature === null) return noUpdate();
  return multipart(boundary, [
    { name: "manifest", body: manifest, signature: signature.trim() },
    { name: "extensions", body: JSON.stringify({ assetRequestHeaders: {} }) },
  ]);
}

function multipart(boundary: string, parts: ReadonlyArray<MultipartPart>): UpdatesResponse {
  return {
    status: 200,
    headers: { "content-type": `multipart/mixed; boundary=${boundary}`, ...PROTOCOL_HEADERS },
    body: multipartBody(parts, boundary),
  };
}

/** GET an asset: `<runtime>/<updateId>/<file>` after the assets route. */
export async function assetResponse(root: string, suffix: string): Promise<UpdatesResponse> {
  const [runtime, id, file, ...rest] = suffix.split("/");
  if (
    rest.length > 0 ||
    !runtime ||
    !id ||
    !file ||
    !isRuntimeVersion(runtime) ||
    !isUpdateId(id) ||
    !isAssetFile(file)
  ) {
    return text(404, "Not Found");
  }
  try {
    const bytes = await NodeFSP.readFile(
      NodePath.join(updateDir(root, runtime, id), "assets", file),
    );
    return {
      status: 200,
      headers: {
        "content-type": contentTypeFor(file),
        // An update's files never change; its id is new on every publish.
        "cache-control": "public, max-age=31536000, immutable",
      },
      body: new Uint8Array(bytes),
    };
  } catch {
    return text(404, "Not Found");
  }
}
