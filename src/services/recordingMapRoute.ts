import { calculateDistanceMeters } from "../utils/locationDuplicate";
import { projectRecordingRoute, routePointKey, type RecordingRoutePoint } from "./recordingRouteProjection";

export type RecordingMapEvidence = {
    startedAtMs: number;
    stoppedAtMs?: number;
    receipts: readonly RecordingRoutePoint[];
};
type MapLog = { id: string; recordedAt: string; latitude: number; longitude: number; accuracy?: number | null };

const LIVE_RECEIPT_STALL_MS = 30_000;

export type LiveReceiptProgress = {
    receiptAtMs: number;
    cloudAtMs: number;
    observedSinceMs: number;
    cloudAdvances: number;
    fallback: boolean;
};

export function observeLiveReceiptProgress(
    previous: LiveReceiptProgress | null,
    receiptAtMs: number | null,
    cloudAtMs: number | null,
    nowMs: number,
): LiveReceiptProgress | null {
    // Keep one filter for the rest of this live map visit once it has switched.
    if (previous?.fallback) return previous;
    if (receiptAtMs === null || cloudAtMs === null || cloudAtMs <= receiptAtMs) return null;
    if (!previous || receiptAtMs !== previous.receiptAtMs || nowMs < previous.observedSinceMs) {
        return { receiptAtMs, cloudAtMs, observedSinceMs: nowMs, cloudAdvances: 0, fallback: false };
    }
    if (cloudAtMs <= previous.cloudAtMs) return previous;
    const cloudAdvances = previous.cloudAdvances + 1;
    return {
        ...previous, cloudAtMs, cloudAdvances,
        fallback: cloudAdvances >= 2 && nowMs - previous.observedSinceMs >= LIVE_RECEIPT_STALL_MS
            && cloudAtMs - receiptAtMs >= LIVE_RECEIPT_STALL_MS,
    };
}

export function recordingMapEvidence(
    startedAtMs: number,
    receipts: readonly RecordingRoutePoint[],
    stoppedAtMs?: number,
    onRejected?: (reason: string) => void,
): RecordingMapEvidence | null {
    const reject = (reason: string) => {
        onRejected?.(reason);
        return null;
    };
    if (!Number.isFinite(startedAtMs)
        || (stoppedAtMs !== undefined && (!Number.isFinite(stoppedAtMs) || stoppedAtMs < startedAtMs))) return reject("invalid-session-boundary");

    const inSession = receipts.filter(point => point.recordedAtMs >= startedAtMs
        && (stoppedAtMs === undefined || point.recordedAtMs <= stoppedAtMs)).sort((a, b) => a.recordedAtMs - b.recordedAtMs);
    if (!inSession.length) return reject("no-receipts-in-session");
    if (inSession[0].recordedAtMs - startedAtMs > 15_000) return reject("late-first-receipt");
    if (!inSession.some(point => point.speed !== null)) return reject("missing-speed");
    if (inSession.some((point, index) => index > 0 && point.recordedAtMs - inSession[index - 1].recordedAtMs > 15_000)) return reject("receipt-gap-over-15-seconds");
    if (stoppedAtMs !== undefined
        && (inSession.length < 4 || stoppedAtMs - inSession.at(-1)!.recordedAtMs > 15_000)) return reject("incomplete-stop-receipts");
    return { startedAtMs, stoppedAtMs, receipts: inSession };
}

export function buildRecordingMapRoute<T extends MapLog>(logs: readonly T[], evidence: RecordingMapEvidence, legacyLogs: readonly T[], diagnostic?: {
    onOmitted: (log: T, reason: string) => void;
    onFallback: (reason: string) => void;
}) {
    const byPoint = new Map<string, T>();
    const points: RecordingRoutePoint[] = [];
    for (const log of logs) {
        const point = {
            recordedAtMs: Date.parse(log.recordedAt), latitude: log.latitude, longitude: log.longitude,
            accuracy: typeof log.accuracy === "number" && Number.isFinite(log.accuracy) && log.accuracy >= 0 ? log.accuracy : null,
            speed: null,
        };
        if (!Number.isFinite(point.recordedAtMs) || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)
            || Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180) {
            diagnostic?.onOmitted(log, "invalid-projection-point");
            continue;
        }
        const key = routePointKey(point);
        if (byPoint.has(key)) {
            diagnostic?.onOmitted(log, "duplicate-projection-point");
            continue;
        }
        byPoint.set(key, log);
        points.push(point);
    }
    const receiptKeys = new Set(evidence.receipts.map(routePointKey));
    if (!points.some(point => receiptKeys.has(routePointKey(point)))) {
        diagnostic?.onFallback("no-matching-cloud-and-receipt-point");
        return null;
    }
    const legacyIds = new Set(legacyLogs.map(log => log.id));
    const result = projectRecordingRoute(points, evidence.receipts, {
        startedAtMs: evidence.startedAtMs,
        stoppedAtMs: evidence.stoppedAtMs,
        observedThroughMs: evidence.receipts.at(-1)!.recordedAtMs,
    }, diagnostic && ((point, reason) => diagnostic.onOmitted(byPoint.get(routePointKey(point))!, reason)));
    const route = result.decisions.flatMap(({ point, decision }) => {
        const log = byPoint.get(routePointKey(point))!;
        if (decision === "kept" || (decision === "kept-without-evidence" && legacyIds.has(log.id))) return [log];
        if (decision === "kept-without-evidence") diagnostic?.onOmitted(log, "unmatched-receipt-and-rejected-by-legacy-filter");
        return [];
    });
    return {
        logs: route,
        distanceMeters: route.reduce((sum, point, index) => {
            const previous = route[index - 1];
            return previous ? sum + calculateDistanceMeters(previous.latitude, previous.longitude, point.latitude, point.longitude) : sum;
        }, 0),
    };
}

export function changedRecordingMapDistance(before: number, after: number) {
    return Math.round(before) !== Math.round(after) ? { before: Math.round(before), after: Math.round(after) } : null;
}
