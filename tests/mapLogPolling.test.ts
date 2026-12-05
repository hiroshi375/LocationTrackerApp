import assert from "node:assert/strict";
import { test } from "node:test";
import { awaitMapLogPage, startMapLogPolling } from "../src/services/mapLogPolling";

function deferred() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

test("a 12-second map read completes before another read is scheduled", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const requests: boolean[] = [];
    const first = deferred();
    const stop = startMapLogPolling(showLoading => {
        requests.push(showLoading);
        return requests.length === 1 ? first.promise : Promise.resolve();
    });

    t.mock.timers.tick(12_000);
    assert.deepEqual(requests, [true]);
    first.resolve();
    await first.promise;
    t.mock.timers.tick(4_999);
    assert.deepEqual(requests, [true]);
    t.mock.timers.tick(1);
    assert.deepEqual(requests, [true, false]);

    await Promise.resolve();
    stop();
    t.mock.timers.tick(10_000);
    assert.deepEqual(requests, [true, false]);
});

test("unfocusing during a pending read prevents it from scheduling another read", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = deferred();
    let requests = 0;
    const stop = startMapLogPolling(() => {
        requests++;
        return first.promise;
    });
    stop();
    first.resolve();
    await first.promise;
    t.mock.timers.tick(20_000);
    assert.equal(requests, 1);
});

test("a stuck map page cancels the original cloud request and lets polling resume", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = deferred();
    const timeout = new Error("canceled");
    let requests = 0;
    const stop = startMapLogPolling(async () => {
        if (++requests > 1) return;
        await assert.rejects(awaitMapLogPage(first.promise, original => {
            assert.equal(original, first.promise);
            first.reject(timeout);
        }), timeout);
    });
    t.mock.timers.tick(59_999);
    assert.equal(requests, 1);
    t.mock.timers.tick(1);
    await first.promise.catch(() => undefined);
    // Drain the cancellation, loader, and scheduler promise continuations.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    t.mock.timers.tick(5_000);
    assert.equal(requests, 2);
    stop();
});
