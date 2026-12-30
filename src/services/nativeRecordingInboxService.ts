import * as Application from "expo-application";
import { recordingRouteReceipts } from "./recordingRouteReceiptService";
import { simplifiedLocationValidationEnabled } from "./simplifiedLocationValidationService";
import { Platform } from "react-native";
import { observeLocationDecision } from "./locationDecisionDiagnosticService";
import { nativeLocationEvidence } from "./locationDecisionDiagnosticCore";
import { requireOptionalNativeModule } from "expo-modules-core";
import { fetchAuthSession } from "aws-amplify/auth";
import type { LocationObject } from "expo-location";
import { handoffRecordingInboxBatch, type RecordingDeliveryContext, type RecordingInboxBatch } from "./nativeRecordingInboxCore";
import { recordRouteReceiptDiagnostic } from "./recordingMapDiagnosticService";

type InboxModule = {
    readAcLogRecordingInboxAsync: (userId: string, sessionId: string) => Promise<string | null>;
    ackAcLogRecordingInboxAsync: (userId: string, sessionId: string, ids: number[]) => Promise<void>;
    sealAcLogRecordingInboxAsync: (userId: string, sessionId: string, closed: boolean) => Promise<void>;
    discardAcLogMotionEvidenceAsync?: (userId: string, sessionId: string) => Promise<void>;
    deleteAcLogRecordingInboxOwnerAsync: (userId: string) => Promise<void>;
};

const hasProductionRouteReceipts = Platform.OS === "android"
    && Application.applicationId === "com.hiroshisato.locationtrackerapp";

function inboxModule(): InboxModule | null {
    if (Platform.OS !== "android") return null;
    const native = requireOptionalNativeModule<InboxModule>("ExpoLocation");
    return native?.readAcLogRecordingInboxAsync ? native : null;
}

export function nativeRecordingDeliveryOptions(state: {
    isRecording: boolean;
    userId: string; recordingSessionId?: string | null; startedAt?: string | null;
    intervalMs: number; distanceMeters: number;
}): { aclogRecordingContext?: string; aclogSimplifiedLocation?: boolean } {
    if (!state.isRecording || !inboxModule() || !state.recordingSessionId || !state.startedAt) return {};
    const startedAtMs = Date.parse(state.startedAt);
    if (!Number.isFinite(startedAtMs)) throw new Error("INVALID_NATIVE_RECORDING_START");
    const context: RecordingDeliveryContext = { userId: state.userId, recordingSessionId: state.recordingSessionId,
        startedAtMs, intervalMs: state.intervalMs, distanceMeters: state.distanceMeters };
    return { aclogRecordingContext: JSON.stringify(context), ...(simplifiedLocationValidationEnabled ? { aclogSimplifiedLocation: true } : {}) };
}

export async function receiveNativeRecordingInbox(serialized: string, upload = true): Promise<void> {
    const native = inboxModule();
    if (!native) throw new Error("NATIVE_RECORDING_INBOX_UNAVAILABLE");
    const deliveryId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let sessionId: string | null = null;
    let owner: string | undefined;
    let stage = "decode";
    const diagnostic = (event: string, fields: object) =>
        recordRouteReceiptDiagnostic(sessionId, event, { deliveryId, source: upload ? "task" : "stop-flush", ...fields });
    const errorFields = (error: unknown) => {
        const details = error as { name?: unknown; code?: unknown; message?: unknown } | null;
        const message = typeof error === "string" ? error : details?.message;
        return {
            errorName: typeof details?.name === "string" ? details.name.slice(0, 80) : null,
            errorCode: typeof details?.code === "number" ? details.code :
                typeof details?.code === "string" ? details.code.slice(0, 80) : null,
            errorMessage: typeof message === "string"
                ? (owner ? message.replaceAll(owner, "[owner]") : message).slice(0, 400)
                : null,
        };
    };
    let batch: RecordingInboxBatch;
    try {
        batch = JSON.parse(serialized) as RecordingInboxBatch;
    } catch (error) {
        // JSON parse errors can contain the raw payload, including coordinates.
        diagnostic("receipt-batch-error", { stage, errorName: "SyntaxError" });
        throw error;
    }
    sessionId = typeof batch?.context?.recordingSessionId === "string" ? batch.context.recordingSessionId : null;
    owner = typeof batch?.context?.userId === "string" ? batch.context.userId : undefined;
    const rows = Array.isArray(batch?.rows) ? batch.rows : [];
    const times = rows.length <= 25 ? rows.map(row => row?.location?.timestamp).filter(Number.isFinite) : [];
    diagnostic("receipt-batch-received", {
        rowCount: rows.length,
        firstNativeRowId: Number.isSafeInteger(rows[0]?.id) ? rows[0].id : null,
        lastNativeRowId: Number.isSafeInteger(rows.at(-1)?.id) ? rows.at(-1)!.id : null,
        earliestRecordedAtMs: times.length ? Math.min(...times) : null,
        latestRecordedAtMs: times.length ? Math.max(...times) : null,
    });
    stage = "validate-batch";
    try {
        await handoffRecordingInboxBatch({
            batch,
            persist: async ({ context, rows }) => {
                stage = "queue-persist";
                for (const row of rows) observeLocationDecision(() => ({
                    path: "native-inbox", stage: "receipt", userId: context.userId, sessionId: context.recordingSessionId,
                    nativeRowId: row.id, receivedAtMs: Date.now(),
                    nativeEvidence: nativeLocationEvidence(row.location),
                    point: { ...row.location.coords, recordedAtMs: row.location.timestamp },
                    intervalMs: context.intervalMs, distanceMeters: context.distanceMeters,
                }));
                const { enqueueLocationBatchForAudit } = await import("./locationLocationQueueService");
                const queued = await enqueueLocationBatchForAudit({ userId: context.userId, recordingSessionId: context.recordingSessionId,
                    source: "background", locations: rows.map(r => r.location as LocationObject), receivedAt: new Date().toISOString() });
                const reason = !hasProductionRouteReceipts ? "receipt-store-disabled"
                    : queued.invalidCount !== 0 ? "queue-invalid-rows"
                    : queued.receivedCount !== rows.length ? "queue-received-count-mismatch"
                    : queued.insertedCount + queued.duplicateCount !== rows.length ? "queue-persisted-count-mismatch"
                    : null;
                const fields = { queueReceivedCount: queued.receivedCount, queueInsertedCount: queued.insertedCount,
                    queueDuplicateCount: queued.duplicateCount, queueInvalidCount: queued.invalidCount };
                if (reason) {
                    diagnostic("receipt-append-result", { outcome: "skipped", reason, ...fields });
                } else {
                    let sqliteStage: "filter" | "open" | "write" = "filter";
                    try {
                        const result = await recordingRouteReceipts.append({ context, rows }, nextStage => {
                            sqliteStage = nextStage;
                            diagnostic("receipt-sqlite-start", { stage: nextStage });
                        });
                        const outcome = result.insertedCount === null ? "skipped"
                            : result.insertedCount === 0 ? "no-op" : "written";
                        diagnostic("receipt-append-result", {
                            outcome, reason: result.insertedCount === null ? "no-eligible-receipts"
                                : result.insertedCount === 0 ? "no-rows-inserted" : null,
                            ...fields, ...result,
                        });
                    } catch (error) {
                        diagnostic("receipt-append-result", { outcome: "failed", stage: sqliteStage, ...fields, ...errorFields(error) });
                        console.warn("Recording route receipts could not be saved");
                    }
                }
                stage = "validate-queue-result";
                return queued;
            },
            acknowledge: (context, ids) => {
                stage = "native-acknowledge";
                return native.ackAcLogRecordingInboxAsync(context.userId, context.recordingSessionId, ids);
            },
        });
    } catch (error) {
        diagnostic("receipt-batch-error", { stage, ...errorFields(error) });
        throw error;
    }
    if (!upload) return;
    // Local handoff is safe even after logout; cloud transmission requires the captured owner.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const auth = await Promise.race([fetchAuthSession(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("INBOX_AUTH_TIMEOUT")), 10_000);
        })]);
        if (auth.tokens?.idToken?.payload.sub !== batch.context.userId) return;
        const { drainLocationQueueSafely } = await import("./locationQueueUploadService");
        await drainLocationQueueSafely({ ...batch.context, forceIncludeRecent: true, maxItems: 25 });
    } finally { if (timer) clearTimeout(timer); }
}

export async function hasNativeRecordingInboxData(userId: string, sessionId: string): Promise<boolean> {
    const native = inboxModule();
    if (Platform.OS === "android" && !native) throw new Error("NATIVE_RECORDING_INBOX_UNAVAILABLE");
    return native ? (await native.readAcLogRecordingInboxAsync(userId, sessionId)) !== null : false;
}

export async function sealAndFlushNativeRecordingInbox(userId: string, sessionId: string): Promise<void> {
    const native = inboxModule(); if (!native) return;
    await native.sealAcLogRecordingInboxAsync(userId, sessionId, true);
    for (let page = 0; page < 100; page++) {
        const batch = await native.readAcLogRecordingInboxAsync(userId, sessionId);
        if (!batch) return;
        const captured = JSON.parse(batch) as RecordingInboxBatch;
        if (captured.context.userId !== userId || captured.context.recordingSessionId !== sessionId)
            throw new Error("NATIVE_RECORDING_INBOX_SCOPE_MISMATCH");
        await receiveNativeRecordingInbox(batch, false);
    }
    throw new Error("NATIVE_RECORDING_INBOX_STILL_PENDING");
}

export async function resumeNativeRecordingInbox(userId: string, sessionId: string): Promise<void> {
    await inboxModule()?.sealAcLogRecordingInboxAsync(userId, sessionId, false);
}

export async function deleteNativeRecordingInboxForAccount(userId: string): Promise<void> {
    await inboxModule()?.deleteAcLogRecordingInboxOwnerAsync(userId);
    if (hasProductionRouteReceipts) await recordingRouteReceipts.removeOwner(userId);
}

/** Compatibility cleanup for diagnostic rows left by older native builds. Also seals late receipts. */
export async function discardNativeQualityEvidence(userId: string, sessionId: string): Promise<void> {
    await inboxModule()?.discardAcLogMotionEvidenceAsync?.(userId, sessionId);
    if (hasProductionRouteReceipts) await recordingRouteReceipts.removeSession(userId, sessionId);
}
