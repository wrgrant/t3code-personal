import { ECHO_BANDS } from "@t3tools/shared/personal/voiceCall";
import { assert, beforeEach, describe, it } from "@effect/vitest";

import {
  activeOutputDevice,
  buildCalibrationProbe,
  clearEchoProfile,
  estimateEchoReturnLossDb,
  formatEchoProfile,
  readEchoProfile,
  saveEchoProfile,
  useEchoProfiles,
} from "./echoCalibration";

describe("echoCalibration", () => {
  beforeEach(() => {
    useEchoProfiles.setState({ profiles: {} });
  });

  it("computes median echo return loss in dB and formats the summary", () => {
    const profile = {
      delayMs: 60,
      bandGainsDb: Array.from({ length: ECHO_BANDS }, (_, i) => -10 - (i % 5)),
    };
    const erlDb = estimateEchoReturnLossDb(profile);
    assert.strictEqual(erlDb, 12);
    assert.strictEqual(
      formatEchoProfile({
        deviceId: "dev-1",
        deviceLabel: "Studio Display Speakers",
        measuredAt: 1_000,
        profile,
        erlDb,
      }),
      "60 ms delay · 12 dB echo loss",
    );
  });

  it("stores, reads, and clears profiles per output device ID", () => {
    const profile = {
      delayMs: 40,
      bandGainsDb: Array.from({ length: ECHO_BANDS }, () => -14),
    };
    saveEchoProfile({
      deviceId: "speakers-1",
      deviceLabel: "MacBook Pro Speakers",
      measuredAt: 1_000,
      profile,
      erlDb: 14,
    });
    saveEchoProfile({
      deviceId: "airpods-2",
      deviceLabel: "AirPods Pro",
      measuredAt: 2_000,
      profile: { ...profile, delayMs: 180 },
      erlDb: 28,
    });

    assert.strictEqual(readEchoProfile("speakers-1")?.profile.delayMs, 40);
    assert.strictEqual(readEchoProfile("airpods-2")?.profile.delayMs, 180);
    assert.isNull(readEchoProfile("unknown"));

    clearEchoProfile("speakers-1");
    assert.isNull(readEchoProfile("speakers-1"));
    assert.strictEqual(readEchoProfile("airpods-2")?.profile.delayMs, 180);
  });

  it("resolves the specific output device matching default's groupId", async () => {
    const device = await activeOutputDevice(async () => [
      {
        deviceId: "default",
        groupId: "grp-speakers",
        kind: "audiooutput",
        label: "Default - MacBook Pro Speakers",
        toJSON: () => ({}),
      },
      {
        deviceId: "hw-speakers-1",
        groupId: "grp-speakers",
        kind: "audiooutput",
        label: "MacBook Pro Speakers",
        toJSON: () => ({}),
      },
      {
        deviceId: "hw-bt-2",
        groupId: "grp-bt",
        kind: "audiooutput",
        label: "AirPods Pro",
        toJSON: () => ({}),
      },
    ]);
    assert.deepStrictEqual(device, {
      deviceId: "hw-speakers-1",
      label: "MacBook Pro Speakers",
    });
  });

  it("builds a bounded calibration probe with lead and tail silence", () => {
    const probe = buildCalibrationProbe(16_000, 2.2);
    assert.strictEqual(probe.length, 35_200);
    assert.strictEqual(probe[0], 0);
    assert.strictEqual(probe[probe.length - 1], 0);
    let peak = 0;
    for (const sample of probe) {
      assert.isTrue(Number.isFinite(sample));
      peak = Math.max(peak, Math.abs(sample));
    }
    assert.isAbove(peak, 0.05);
    assert.isAtMost(peak, 0.25);
  });
});
