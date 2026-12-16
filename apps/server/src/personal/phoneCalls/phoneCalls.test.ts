// oxlint-disable effecttsgo/node-builtin-import -- the phone-call store and sender are plain Node; so is their test.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";

import {
  ApnsSender,
  apnsHost,
  keyedSender,
  loadApnsConfig,
  providerToken,
  type PushRequest,
  type PushResponse,
  voipPush,
} from "./apns.ts";
import {
  checkDevice,
  MAX_DEVICES,
  type PhoneDevice,
  parseDevices,
  readDevices,
  upsertDevice,
  writeDevices,
} from "./deviceStore.ts";
import { PhoneCallProblem, PhoneCalls } from "./PhoneCalls.ts";
import {
  ANSWERING_GRACE_MS,
  fallbackNotice,
  openingLine,
  RING_MISSED_AFTER_MS,
  RingBook,
} from "./rings.ts";

const TOKEN = "ab".repeat(32);
const NOW = "2026-12-15T12:00:00.000Z";

const device = (overrides: Partial<PhoneDevice> = {}): PhoneDevice => ({
  token: TOKEN,
  environmentId: "env-1",
  apsEnvironment: "production",
  bundleId: "dev.wgrant.t3personal",
  updatedAt: NOW,
  ...overrides,
});

let dir = "";
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "phone-calls-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

describe("device store", () => {
  it("accepts a phone's registration and refuses a malformed one", () => {
    const ok = checkDevice(
      {
        token: TOKEN.toUpperCase(),
        environmentId: "env-1",
        bundleId: "dev.wgrant.t3personal",
        apsEnvironment: "production",
      },
      NOW,
    );
    assert.deepStrictEqual(ok, device());
    assert.match(String(checkDevice({ ...device(), token: "not-hex" }, NOW)), /token/);
    assert.match(
      String(checkDevice({ ...device(), apsEnvironment: "dev" }, NOW)),
      /apsEnvironment/,
    );
    assert.match(String(checkDevice({ ...device(), bundleId: "x" }, NOW)), /bundleId/);
    assert.match(String(checkDevice({ ...device(), environmentId: "" }, NOW)), /environmentId/);
    assert.match(String(checkDevice(null, NOW)), /object/);
  });

  it("keeps one entry per token and per app on an environment, newest first, capped", () => {
    const a = device({ token: "01".repeat(32) });
    const b = device({ token: "02".repeat(32), environmentId: "env-2" });
    // A new token for the same app on env-1 replaces a's entry.
    const c = device({ token: "03".repeat(32) });
    assert.deepStrictEqual(
      upsertDevice(upsertDevice(upsertDevice([], a), b), c).map((d) => d.token),
      [c.token, b.token],
    );
    let many: ReadonlyArray<PhoneDevice> = [];
    for (let i = 0; i < MAX_DEVICES + 2; i++)
      many = upsertDevice(
        many,
        device({ token: `${i}`.padStart(64, "0"), environmentId: `e${i}` }),
      );
    assert.strictEqual(many.length, MAX_DEVICES);
  });

  it("round-trips through the file, owner-only, and reads a missing or broken file as none", async () => {
    const path = NodePath.join(dir, "nested", "devices.json");
    assert.deepStrictEqual(await readDevices(path), []);
    await writeDevices(path, [device()]);
    assert.deepStrictEqual(await readDevices(path), [device()]);
    assert.strictEqual((await NodeFSP.stat(path)).mode & 0o777, 0o600);
    assert.deepStrictEqual(parseDevices("{nope"), []);
    assert.deepStrictEqual(parseDevices('[{"token":"bad"}]'), []);
  });
});

describe("rings", () => {
  const ring = {
    ringId: "r1",
    threadId: "t1",
    callerThreadId: "t1",
    caller: "David",
    reason: "the venue needs an answer by noon",
    decision: "Book the 6 pm slot or the 7 pm?",
    createdAt: 0,
  };

  it("opens with who, why and what needs deciding, and nothing else", () => {
    assert.strictEqual(
      openingLine(ring),
      "William, this is David. The venue needs an answer by noon. Book the 6 pm slot or the 7 pm?",
    );
    assert.strictEqual(
      openingLine({ ...ring, reason: "Because the deadline moved" }),
      "William, this is David. The deadline moved. Book the 6 pm slot or the 7 pm?",
    );
    assert.strictEqual(
      openingLine({ ...ring, reason: "I'm calling because the build broke." }),
      "William, this is David. The build broke. Book the 6 pm slot or the 7 pm?",
    );
  });

  it("gives the opening line to the first call that answers, once", () => {
    const book = new RingBook();
    book.add(ring);
    assert.strictEqual(book.takeOpening("r1", 1_000), openingLine(ring));
    assert.strictEqual(book.get("r1")?.state, "answered");
    assert.strictEqual(book.takeOpening("r1", 2_000), null);
    // An answered ring can't then be declined or missed.
    assert.strictEqual(book.end("r1", "missed", 3_000), null);
  });

  it("refuses an answer after the ring ended or timed out", () => {
    const book = new RingBook();
    book.add(ring);
    assert.strictEqual(book.end("r1", "declined", 1_000)?.state, "declined");
    assert.strictEqual(book.answer("r1", 2_000), null);
    book.add({ ...ring, ringId: "r2" });
    assert.strictEqual(book.answer("r2", RING_MISSED_AFTER_MS + 1), null);
    assert.strictEqual(book.answer("unknown", 0), null);
  });

  it("tells the agent that rang to leave a card", () => {
    const book = new RingBook();
    const added = book.add(ring);
    const notice = fallbackNotice(added, "declined");
    assert.include(notice, "William declined your call about: the venue needs an answer by noon");
    assert.include(notice, "t3_request_decision");
    assert.include(fallbackNotice(added, "missed"), "didn't answer");
    const pickedUp = book.answering("r1", 1_000);
    assert.include(fallbackNotice(pickedUp!, "missed"), "picked up, but the call couldn't start");
  });

  it("holds a picked-up ring open past the ring for the call to start, then no longer", () => {
    const book = new RingBook();
    book.add(ring);
    assert.strictEqual(book.answering("r1", 30_000)?.answeringAt, 30_000);
    // A second report keeps the first time.
    assert.strictEqual(book.answering("r1", 40_000)?.answeringAt, 30_000);
    assert.strictEqual(book.answer("r1", RING_MISSED_AFTER_MS + 10_000)?.state, "answered");
    book.add({ ...ring, ringId: "r2" });
    book.answering("r2", 30_000);
    assert.strictEqual(book.answer("r2", 30_000 + ANSWERING_GRACE_MS), null);
    // Picking up a ring that already rang out or ended changes nothing.
    book.add({ ...ring, ringId: "r3" });
    assert.strictEqual(book.answering("r3", RING_MISSED_AFTER_MS + 1), null);
    book.end("r3", "declined", 0);
    assert.strictEqual(book.answering("r3", 0), null);
  });
});

describe("APNs", () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  it("signs an ES256 provider token Apple can verify", () => {
    const token = providerToken({ teamId: "67QG5TRJ5V", keyId: "ABCDE12345" }, pem, 1_000);
    const [header, claims, signature] = token.split(".") as [string, string, string];
    assert.deepStrictEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
      alg: "ES256",
      kid: "ABCDE12345",
    });
    assert.deepStrictEqual(JSON.parse(Buffer.from(claims, "base64url").toString()), {
      iss: "67QG5TRJ5V",
      iat: 1_000,
    });
    const verified = NodeCrypto.verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    );
    assert.isTrue(verified);
  });

  it("sends a VoIP push to the app's .voip topic, now or never", () => {
    const request = voipPush(device(), { ringId: "r1" }, "jwt", "id-1");
    assert.strictEqual(request.origin, "https://api.push.apple.com");
    assert.strictEqual(request.path, `/3/device/${TOKEN}`);
    assert.deepStrictEqual(request.headers, {
      authorization: "bearer jwt",
      "apns-push-type": "voip",
      "apns-topic": "dev.wgrant.t3personal.voip",
      "apns-priority": "10",
      "apns-expiration": "0",
      "apns-id": "id-1",
    });
    assert.strictEqual(apnsHost({ apsEnvironment: "sandbox" }), "api.sandbox.push.apple.com");
  });

  it("reuses the provider token for 40 minutes and drops it when Apple refuses it", async () => {
    let now = 0;
    let reads = 0;
    const tokens: string[] = [];
    let status = 200;
    const sender = new ApnsSender(
      { teamId: "67QG5TRJ5V", keyId: "ABCDE12345", keyPath: "/unused" },
      async (request: PushRequest): Promise<PushResponse> => {
        tokens.push(request.headers.authorization ?? "");
        return { status, reason: status === 200 ? null : "ExpiredProviderToken" };
      },
      () => now,
      async () => {
        reads++;
        return pem;
      },
    );
    await sender.send(device(), {}, "a");
    now = 39 * 60;
    await sender.send(device(), {}, "b");
    assert.strictEqual(tokens[0], tokens[1]);
    now = 41 * 60;
    status = 403;
    await sender.send(device(), {}, "c");
    status = 200;
    await sender.send(device(), {}, "d");
    assert.strictEqual(reads, 3);
    assert.notStrictEqual(tokens[1], tokens[2]);
  });

  it("says what William still has to set up when apns.json is missing or incomplete", async () => {
    const path = NodePath.join(dir, "apns.json");
    assert.match(await loadApnsConfig(path).then(String), /APNs auth key/);
    await NodeFSP.writeFile(path, JSON.stringify({ teamId: "67QG5TRJ5V", keyId: "ABCDE12345" }));
    assert.match(await loadApnsConfig(path).then(String), /keyPath/);
    const keyPath = NodePath.join(dir, "AuthKey.p8");
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ teamId: "67QG5TRJ5V", keyId: "ABCDE12345", keyPath }),
    );
    assert.match(await loadApnsConfig(path).then(String), /no key file/);
    await NodeFSP.writeFile(keyPath, pem);
    const key = { teamId: "67QG5TRJ5V", keyId: "ABCDE12345", keyPath };
    // A flat key serves both environments.
    assert.deepStrictEqual(await loadApnsConfig(path), { production: key, sandbox: key });
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ teamId: "67QG5TRJ5V", production: { keyId: "ABCDE12345", keyPath } }),
    );
    assert.deepStrictEqual(await loadApnsConfig(path), { production: key });
    await NodeFSP.writeFile(
      path,
      JSON.stringify({ teamId: "67QG5TRJ5V", sandbox: { keyId: "nope", keyPath } }),
    );
    assert.match(await loadApnsConfig(path).then(String), /sandbox\.keyId/);
  });

  it("sends with the key for the phone's APNs environment, and says when there is none", async () => {
    const used: string[] = [];
    const key = (keyId: string) => ({ teamId: "67QG5TRJ5V", keyId, keyPath: "/unused" });
    const sender = keyedSender({ production: key("PROD000001") }, (config) => ({
      send: async () => {
        used.push(config.keyId);
        return { status: 200, reason: null };
      },
    }));
    assert.strictEqual((await sender.send(device(), {}, "a")).status, 200);
    assert.deepStrictEqual(used, ["PROD000001"]);
    const none = await sender.send(device({ apsEnvironment: "sandbox" }), {}, "b");
    assert.deepStrictEqual(none, { status: 0, reason: "no APNs key for sandbox in apns.json" });
  });
});

describe("ringing William", () => {
  interface Harness {
    readonly calls: PhoneCalls;
    readonly pushes: Array<{ token: string; payload: Record<string, unknown> }>;
    readonly notices: string[];
    readonly timers: Array<{ run: () => Promise<unknown>; ms: number }>;
    status: number;
    now: number;
  }

  const harness = async (devices: ReadonlyArray<PhoneDevice> = [device()]) => {
    const path = NodePath.join(dir, "devices.json");
    await writeDevices(path, devices);
    const h: Harness = {
      pushes: [],
      notices: [],
      timers: [],
      status: 200,
      now: 0,
      calls: undefined as unknown as PhoneCalls,
    };
    const sender = {
      send: async (target: PhoneDevice, payload: Record<string, unknown>) => {
        h.pushes.push({ token: target.token, payload });
        return { status: h.status, reason: h.status === 200 ? null : "Unregistered" };
      },
    };
    (h as { calls: PhoneCalls }).calls = new PhoneCalls({
      devicesPath: path,
      apns: async () => sender,
      now: () => h.now,
      setTimer: (run, ms) => void h.timers.push({ run, ms }),
      newId: () => "ring-1",
    });
    return { h, path };
  };

  const input = (h: Harness) => ({
    threadId: "t-david",
    callerThreadId: "t-david",
    caller: "David",
    reason: "the venue needs an answer by noon",
    decision: "6 pm or 7 pm?",
    notify: async (text: string) => void h.notices.push(text),
  });

  it("pushes the ring to the phone with the thread and the environment it knows", async () => {
    const { h } = await harness();
    assert.deepStrictEqual(await h.calls.call(input(h)), { ringId: "ring-1", phones: 1 });
    assert.deepStrictEqual(h.pushes[0]?.payload, {
      ringId: "ring-1",
      threadId: "t-david",
      environmentId: "env-1",
      caller: "David",
      reason: "the venue needs an answer by noon",
      decision: "6 pm or 7 pm?",
    });
    await h.calls.call(input(h)).then(
      () => assert.fail("a second ring while one rings"),
      (error: unknown) => assert.match((error as Error).message, /already ringing/),
    );
  });

  it("answering opens the call with the reason; nobody is woken", async () => {
    const { h } = await harness();
    await h.calls.call(input(h));
    assert.isTrue(h.calls.answer("ring-1"));
    assert.include(h.calls.takeOpening("ring-1") ?? "", "6 pm or 7 pm?");
    await Promise.all(h.timers.map((timer) => timer.run()));
    assert.deepStrictEqual(h.notices, []);
  });

  it("a decline wakes the agent once; the timeout after it does nothing", async () => {
    const { h } = await harness();
    await h.calls.call(input(h));
    assert.isTrue(await h.calls.end("ring-1", "declined"));
    assert.isFalse(await h.calls.end("ring-1", "missed"));
    await Promise.all(h.timers.map((timer) => timer.run()));
    assert.strictEqual(h.notices.length, 1);
    assert.include(h.notices[0] ?? "", "declined");
    assert.strictEqual(h.calls.takeOpening("ring-1"), null);
  });

  it("a ring answered on the phone never wakes the agent, by timer or a late report", async () => {
    const { h } = await harness();
    await h.calls.call(input(h));
    assert.isTrue(h.calls.answering("ring-1"));
    h.now = 5_000;
    assert.isNotNull(h.calls.takeOpening("ring-1"));
    h.now = 200_000;
    await Promise.all(h.timers.map((timer) => timer.run()));
    assert.isFalse(await h.calls.end("ring-1", "missed"));
    assert.strictEqual(h.calls.ring("ring-1")?.state, "answered");
    assert.deepStrictEqual(h.notices, []);
  });

  it("a locked phone that picked up gets the grace to start the call; past it, the agent hears", async () => {
    const { h } = await harness();
    await h.calls.call(input(h));
    h.now = 20_000;
    assert.isTrue(h.calls.answering("ring-1"));
    // The ring's own 60 s timer passes over a pick-up still starting.
    h.now = RING_MISSED_AFTER_MS;
    await h.timers[0]!.run();
    assert.strictEqual(h.calls.ring("ring-1")?.state, "ringing");
    assert.deepStrictEqual(h.notices, []);
    // The call starts late and still opens with the reason.
    h.now = 70_000;
    assert.include(h.calls.takeOpening("ring-1") ?? "", "6 pm or 7 pm?");

    const second = await harness();
    await second.h.calls.call(input(second.h));
    second.h.now = 20_000;
    second.h.calls.answering("ring-1");
    assert.strictEqual(second.h.timers[1]?.ms, ANSWERING_GRACE_MS);
    second.h.now = 20_000 + ANSWERING_GRACE_MS;
    await Promise.all(second.h.timers.map((timer) => timer.run()));
    assert.strictEqual(second.h.calls.ring("ring-1")?.state, "missed");
    assert.strictEqual(second.h.notices.length, 1);
    assert.include(second.h.notices[0] ?? "", "picked up, but the call couldn't start");
  });

  it("no answer by the timeout counts as missed and wakes the agent", async () => {
    const { h } = await harness();
    await h.calls.call(input(h));
    await Promise.all(h.timers.map((timer) => timer.run()));
    assert.strictEqual(h.calls.ring("ring-1")?.state, "missed");
    assert.include(h.notices[0] ?? "", "didn't answer");
  });

  it("refuses plainly with no phone, no reason, or a push Apple refused, and forgets dead tokens", async () => {
    const empty = await harness([]);
    await empty.h.calls.call(input(empty.h)).then(
      () => assert.fail("rang with no phone"),
      (error: unknown) => {
        assert.instanceOf(error, PhoneCallProblem);
        assert.match(error.message, /build 5/);
      },
    );
    const { h, path } = await harness();
    await h.calls.call({ ...input(h), reason: " " }).then(
      () => assert.fail("rang with no reason"),
      (error: unknown) => assert.match((error as Error).message, /reason/),
    );
    h.status = 410;
    await h.calls.call(input(h)).then(
      () => assert.fail("rang through a refused push"),
      (error: unknown) => assert.match((error as Error).message, /410 Unregistered/),
    );
    assert.deepStrictEqual(await readDevices(path), []);
    assert.strictEqual(h.calls.ring("ring-1")?.state, "failed");
  });

  it("registers a phone through the same checks as the store", async () => {
    const { h, path } = await harness([]);
    assert.match(String(await h.calls.registerDevice({ token: "x" })), /token/);
    await h.calls.registerDevice({
      token: TOKEN,
      environmentId: "env-1",
      bundleId: "dev.wgrant.t3personal",
      apsEnvironment: "sandbox",
    });
    assert.strictEqual((await readDevices(path))[0]?.apsEnvironment, "sandbox");
  });
});
