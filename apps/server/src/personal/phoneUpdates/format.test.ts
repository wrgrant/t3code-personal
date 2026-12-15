// oxlint-disable effecttsgo/node-builtin-import -- format.ts is plain Node (the publish script imports it); so is its test.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import {
  assetResponse,
  currentFile,
  manifestResponse,
  parseMultipart,
  sha256Base64Url,
  signatureHeader,
  updateDir,
  verifySignatureHeader,
} from "./format.ts";

const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const other = NodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const RUNTIME = "abc123";
const ID = "0b9a7c4e-1f2d-4c3b-9a8e-7d6c5b4a3f21";
const BOUNDARY = "b";
let root = "";

async function publish(id = ID) {
  const dir = updateDir(root, RUNTIME, id);
  await NodeFSP.mkdir(NodePath.join(dir, "assets"), { recursive: true });
  const bundle = new TextEncoder().encode("console.log('hi')");
  await NodeFSP.writeFile(NodePath.join(dir, "assets", "k1.bundle"), bundle);
  const manifest = JSON.stringify({
    id,
    runtimeVersion: RUNTIME,
    launchAsset: { hash: sha256Base64Url(bundle) },
  });
  await NodeFSP.writeFile(NodePath.join(dir, "manifest.json"), manifest);
  await NodeFSP.writeFile(
    NodePath.join(dir, "manifest.sig"),
    signatureHeader(manifest, privateKey),
  );
  await NodeFSP.writeFile(currentFile(root, RUNTIME), JSON.stringify({ kind: "update", id }));
  return manifest;
}

const ask = (headers: Record<string, string>) =>
  manifestResponse(
    root,
    { "expo-platform": "ios", "expo-runtime-version": RUNTIME, ...headers },
    undefined,
    BOUNDARY,
  );

beforeEach(async () => {
  root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "phone-updates-"));
});
afterEach(async () => {
  await NodeFSP.rm(root, { recursive: true, force: true });
});

describe("phone updates", () => {
  it("signs a manifest the phone's certificate accepts, and nothing else", () => {
    const header = signatureHeader("{}", privateKey);
    assert.match(header, /^sig="[A-Za-z0-9+/=]+", keyid="main"$/);
    assert.isTrue(verifySignatureHeader("{}", header, publicKey));
    assert.isFalse(verifySignatureHeader("{ }", header, publicKey));
    assert.isFalse(verifySignatureHeader("{}", header, other.publicKey));
  });

  it("has nothing for a runtime with no update, or a phone already on it", async () => {
    assert.strictEqual((await ask({})).status, 204);
    await publish();
    assert.strictEqual((await ask({ "expo-current-update-id": ID })).status, 204);
  });

  it("serves the current update as signed multipart", async () => {
    const manifest = await publish();
    const response = await ask({ "expo-current-update-id": "embedded" });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["expo-protocol-version"], "1");
    assert.strictEqual(response.headers["content-type"], `multipart/mixed; boundary=${BOUNDARY}`);
    const parts = parseMultipart(String(response.body), BOUNDARY);
    assert.strictEqual(parts.manifest?.body, manifest);
    assert.isTrue(verifySignatureHeader(manifest, parts.manifest?.signature ?? "", publicKey));
    assert.deepStrictEqual(JSON.parse(parts.extensions?.body ?? ""), { assetRequestHeaders: {} });
  });

  it("refuses other platforms and malformed runtimes", async () => {
    assert.strictEqual((await ask({ "expo-platform": "android" })).status, 400);
    assert.strictEqual((await ask({ "expo-runtime-version": "../x" })).status, 400);
  });

  it("serves a rollback directive only to phones on an update", async () => {
    const dir = NodePath.join(root, RUNTIME, "rollback");
    await NodeFSP.mkdir(dir, { recursive: true });
    const directive = JSON.stringify({ type: "rollBackToEmbedded", parameters: {} });
    await NodeFSP.writeFile(NodePath.join(dir, "directive.json"), directive);
    await NodeFSP.writeFile(
      NodePath.join(dir, "directive.sig"),
      signatureHeader(directive, privateKey),
    );
    await NodeFSP.writeFile(currentFile(root, RUNTIME), JSON.stringify({ kind: "rollback" }));
    const onEmbedded = await ask({ "expo-current-update-id": "e", "expo-embedded-update-id": "e" });
    assert.strictEqual(onEmbedded.status, 204);
    const onUpdate = await ask({ "expo-current-update-id": ID, "expo-embedded-update-id": "e" });
    const parts = parseMultipart(String(onUpdate.body), BOUNDARY);
    assert.isTrue(verifySignatureHeader(directive, parts.directive?.signature ?? "", publicKey));
  });

  it("serves an update's files and nothing outside them", async () => {
    await publish();
    const ok = await assetResponse(root, `${RUNTIME}/${ID}/k1.bundle`);
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.headers["content-type"], "application/javascript");
    assert.strictEqual(new TextDecoder().decode(ok.body as Uint8Array), "console.log('hi')");
    for (const suffix of [
      `${RUNTIME}/${ID}/../manifest.json`,
      `${RUNTIME}/${ID}/missing.png`,
      `${RUNTIME}/not-an-id/k1.bundle`,
      `..%2F/${ID}/k1.bundle`,
    ]) {
      assert.strictEqual((await assetResponse(root, suffix)).status, 404, suffix);
    }
  });
});
