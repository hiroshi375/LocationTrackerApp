import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRecordingMapRoute, changedRecordingMapDistance, observeLiveReceiptProgress, recordingMapEvidence } from "../src/services/recordingMapRoute";

test("live fallback requires continued cloud progress while receipts stall and stays selected after catch-up", () => {
    const start = observeLiveReceiptProgress(null, 10_000, 15_000, 20_000)!;
    const next = observeLiveReceiptProgress(start, 10_000, 35_000, 40_000)!;
    assert.equal(next.fallback, false);
    assert.equal(observeLiveReceiptProgress(next, 10_000, 35_000, 51_000), next);
    const switched = observeLiveReceiptProgress(next, 10_000, 42_000, 51_000)!;
    assert.equal(switched.fallback, true);
    assert.equal(switched.cloudAdvances, 2);
    assert.equal(observeLiveReceiptProgress(switched, 43_000, 42_000, 55_000), switched);
});

test("receipt progress resets the live fallback observation even while cloud is ahead", () => {
    const start = observeLiveReceiptProgress(null, 10_000, 20_000, 20_000)!;
    const next = observeLiveReceiptProgress(start, 10_000, 40_000, 40_000)!;
    const advanced = observeLiveReceiptProgress(next, 12_000, 45_000, 52_000)!;
    assert.equal(advanced.cloudAdvances, 0);
    assert.equal(advanced.observedSinceMs, 52_000);
    assert.equal(advanced.fallback, false);
    assert.equal(observeLiveReceiptProgress(advanced, 45_000, 45_000, 53_000), null);
    assert.equal(observeLiveReceiptProgress(advanced, null, 45_000, 53_000), null);
});

const fix = (seconds: number, meters: number, speed: number | null = 0.05) =>
    Object.freeze({ recordedAtMs: seconds * 1000, latitude: meters / 111195, longitude: 0, accuracy: 3, speed });
const log = (point: ReturnType<typeof fix>, id: string) =>
    Object.freeze({ ...point, recordedAt: new Date(point.recordedAtMs).toISOString(), id });

test("map line and distance wait together for follow-up fixes", () => {
    const points = Array.from({ length: 11 }, (_, i) => fix(i * 5, i * 9, 1.8));
    const logs = [log(points[0], "start"), log(points[6], "moving")];
    const early = buildRecordingMapRoute(logs, recordingMapEvidence(0, points.slice(0, 10))!, logs);
    assert.deepEqual(early, { logs: [logs[0]], distanceMeters: 0 });
    const later = buildRecordingMapRoute(logs, recordingMapEvidence(0, points)!, logs);
    assert.deepEqual(later?.logs, logs);
    assert.ok(Math.abs(later!.distanceMeters - 54) < 0.01);
});

test("saved route holds a terminal shift without modifying the original and reports both displayed amounts", () => {
    const points = Object.freeze([fix(0, 0), fix(5, 0), fix(10, 0), fix(15, 0), fix(20, 0), fix(25, 9)]);
    const logs = Object.freeze([log(points[0], "start"), log(points[5], "shift")]);
    const copy = JSON.stringify(logs);
    const result = buildRecordingMapRoute(logs, recordingMapEvidence(0, points, 26_000)!, logs);
    assert.deepEqual(result, { logs: [logs[0]], distanceMeters: 0 });
    assert.deepEqual(changedRecordingMapDistance(9, result!.distanceMeters), { before: 9, after: 0 });
    assert.equal(changedRecordingMapDistance(0, result!.distanceMeters), null);
    assert.equal(JSON.stringify(logs), copy);
});

test("old and incomplete recordings fall back, and unmatched points keep the original map eligibility", () => {
    const points = Array.from({ length: 15 }, (_, i) => fix(i * 5, i * 3, 0.6));
    const unmatched = log(fix(6, 1000), "unmatched");
    const matching = log(points[0], "matching");
    assert.equal(recordingMapEvidence(0, [], 71_000), null);
    assert.equal(recordingMapEvidence(0, [points[0], ...points.slice(5)], 71_000), null);
    const evidence = recordingMapEvidence(0, points, 71_000)!;
    assert.equal(buildRecordingMapRoute([unmatched], evidence, []), null);
    assert.deepEqual(buildRecordingMapRoute([matching, unmatched], evidence, [matching])?.logs, [matching]);
    assert.deepEqual(buildRecordingMapRoute([matching, unmatched], evidence, [matching, unmatched])?.logs, [matching, unmatched]);
});

test("live distance stays flat during a sustained stationary coordinate drift", () => {
    const points = Array.from({ length: 31 }, (_, i) => i < 6
        ? fix(i * 5, i * 10, 2)
        : fix(i * 5, 50 + (i - 5) * 8, 0.05));
    const logs = [0, 5, 6, 10, 15, 20, 25].map(i => log(points[i], String(i)));
    for (const receiptCount of [16, 21, 26, 31]) {
        const result = buildRecordingMapRoute(logs.filter(item => item.recordedAtMs <= points[receiptCount - 1].recordedAtMs),
            recordingMapEvidence(0, points.slice(0, receiptCount))!, logs);
        assert.deepEqual(result?.logs, logs.slice(0, 2));
        assert.ok(Math.abs(result!.distanceMeters - 50) < 0.01);
    }
});

test("live map diagnostics report receipt cutoff and tail hold without changing the route", () => {
    const receipts = Array.from({ length: 11 }, (_, i) => fix(i * 5, i * 9, 1.8));
    const logs = [log(receipts[0], "start"), log(receipts[8], "tail"), log(fix(55, 99, 1.8), "newer")];
    const evidence = recordingMapEvidence(0, receipts)!;
    const omitted = new Map<string, string>();
    const result = buildRecordingMapRoute(logs, evidence, logs, {
        onOmitted: (item, reason) => omitted.set(item.id, reason),
        onFallback: reason => assert.fail(reason),
    });
    assert.deepEqual(result, buildRecordingMapRoute(logs, evidence, logs));
    assert.equal(omitted.get("newer"), "after-latest-receipt");
    assert.equal(omitted.get("tail"), "within-last-20-seconds");

    let reason;
    assert.equal(recordingMapEvidence(0, [receipts[0], ...receipts.slice(4)], undefined, value => {
        reason = value;
    }), null);
    assert.equal(reason, "receipt-gap-over-15-seconds");

    const unmatched = [logs[2]];
    assert.equal(buildRecordingMapRoute(unmatched, evidence, unmatched, {
        onOmitted: () => assert.fail("no projection should run"),
        onFallback: value => { reason = value; },
    }), null);
    assert.equal(reason, "no-matching-cloud-and-receipt-point");
});
