import { isBeforeRecordingStart, matchingRecordingStart } from "./recordingStartBoundary";
import { getRecordingPlanLimitState } from "./recordingPlanLimitService";
import { recordingLifecycle } from "./recordingLifecycleService";
import { mayReplayStoppedPoint } from "./recordingLifecycleCore";
import { collectNonHeldRows } from "./locationQualityReviewCore";
import { ENABLE_LOCATION_QUALITY_REVIEW, hasPendingLocationQualityReview, holdAbnormalLocationForReview } from "./locationQualityReviewService";
import { acceptedLocationBaselines } from "./acceptedLocationBaselineService";
import { observeLocationDecision } from "./locationDecisionDiagnosticService";
import { selectAcceptedBaseline } from "./acceptedLocationBaselineCore";
import { isAccountDeletionPending } from "./accountDeletionState";
import { createLocationLog, isQueueEvidenceUploadHeld } from "./locationLogWriteService";
import { fetchAuthSession } from "aws-amplify/auth";

import {
    SQLITE_QUEUE_CREATE_TIMEOUT_MS,
    SQLITE_QUEUE_UPLOAD_MAX_ITEMS,
    SQLITE_QUEUE_UPLOAD_MIN_AGE_MS,
    SQLITE_QUEUE_UPLOAD_TIME_BUDGET_MS,
} from "../config/locationQueueFeatureFlags";
import { client } from "../lib/client";
import {
    calculateDistanceMeters,
    isAbnormalSpeedLocation,
    isExactDuplicateLocation,
    isLowAccuracyLocation,
    isNearDuplicateLocation,
} from "../utils/locationDuplicate";
import {
    getLatestAcceptedLocationQueueRow,
    getLocationQueueStatusSummary,
    getPendingLocationQueueRows,
    markLocationQueueRowDuplicate,
    markLocationQueueRowFailed,
    markLocationQueueRowSent,
    markLocationQueueRowSkipped,
    isLocationQueueSessionDiscarded,
    type PendingLocationQueueRow,
} from "./locationLocationQueueService";
import {
    acquireLocationSaveLock,
    createLocationLogId,
    createLocationSaveLockScopeKey,
    isDuplicateLocationCreateError,
    releaseLocationSaveLock,
} from "./locationLogDeduplicationService";

import { incrementRecordingContinuationPointCount } from "./recordingContinuationService";

import {
    releaseRecordingPlanPointReservation,
    reserveRecordingPlanPoint,
} from "./recordingPlanLimitService";

type DrainLocationQueueInput = {
    userId: string;
    recordingSessionId: string;
    intervalMs: number;
    distanceMeters: number;
    fallbackSharedOwners?: string[];
    forceIncludeRecent?: boolean;
    /*
     * 未指定の場合はbackground用既定値
     * SQLITE_QUEUE_UPLOAD_MAX_ITEMSを使用する。
     *
     * foreground復帰・停止処理では大きな値を指定可能。
     */
    maxItems?: number;
};

export type DrainLocationQueueResult = {
    pendingCount: number;
    processedCount: number;
    sentCount: number;
    duplicateCount: number;
    skippedCount: number;
    failedCount: number;
    timedOutCount: number;
    durationMs: number;
    stopReason:
        | "empty"
        | "completed"
        | "alreadyRunning"
        | "queueEvidenceUploadHeld"
        | "timeBudgetExceeded"
        | "createTimedOut"
        | "createFailed"
        | "qualityReviewPending"
        | "stoppedSessionReviewPending"
        | "startBoundaryReviewPending"
        | "locationSaveLockBusy"
        | "planLimitReached";
};

export type DrainLocationQueueRepeatedResult = {
    iterationCount: number;
    processedCount: number;
    sentCount: number;
    duplicateCount: number;
    skippedCount: number;
    failedCount: number;
    timedOutCount: number;
    remainingPendingCount: number | null;
    stopReason:
        | "empty"
        | "completed"
        | "alreadyRunning"
        | "queueEvidenceUploadHeld"
        | "timeBudgetExceeded"
        | "createTimedOut"
        | "createFailed"
        | "qualityReviewPending"
        | "stoppedSessionReviewPending"
        | "startBoundaryReviewPending"
        | "locationSaveLockBusy"
        | "planLimitReached"
        | "maxIterationsReached";
};

type AcceptedLocation = {
    latitude: number;
    longitude: number;
    recordedAt: number;
};

/**
 * 認証セッション強制更新の最大待機時間。
 */
const SQLITE_QUEUE_AUTH_REFRESH_TIMEOUT_MS = 8_000;

/**
 * 全体時間予算の残りがこの値以下なら、
 * 新しいLocationLog.createを開始しない。
 */
const SQLITE_QUEUE_MIN_CREATE_TIMEOUT_MS = 1_000;

const SQLITE_QUEUE_UPLOAD_MAX_OVERRIDE_ITEMS = 20;

function resolveQueueUploadMaxItems(value?: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) {
        return SQLITE_QUEUE_UPLOAD_MAX_ITEMS;
    }

    return Math.max(
        1,
        Math.min(Math.trunc(value), SQLITE_QUEUE_UPLOAD_MAX_OVERRIDE_ITEMS),
    );
}

class QueueOperationTimeoutError extends Error {
    readonly operationName: string;
    readonly timeoutMs: number;

    constructor(operationName: string, timeoutMs: number) {
        super(`${operationName} timed out after ${timeoutMs}ms.`);

        this.name = "QueueOperationTimeoutError";
        this.operationName = operationName;
        this.timeoutMs = timeoutMs;
    }
}

function isQueueOperationTimeoutError(
    error: unknown,
): error is QueueOperationTimeoutError {
    return error instanceof QueueOperationTimeoutError;
}

type DrainQueueState = {
    promise: Promise<DrainLocationQueueResult>;
    startedAtMs: number;
    executionId: number;
};

let drainQueueState: DrainQueueState | null = null;
let nextDrainExecutionId = 1;

export function isLocationQueueDrainInProgress(): boolean {
    return drainQueueState !== null;
}

const QUEUE_RUNTIME_BOOT_ID = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

console.log("[QUEUE_RUNTIME_BOOT]", {
    runtimeBootId: QUEUE_RUNTIME_BOOT_ID,
    bootedAt: new Date().toISOString(),
});

/**
 * 同一JSプロセス内でSQLiteキュー送信を直列化する。
 *
 * ただし、一定時間を超えて残っているロックは、
 * Androidバックグラウンド停止などによる古い処理とみなし失効させる。
 */
export async function drainLocationQueueSafely(
    input: DrainLocationQueueInput,
): Promise<DrainLocationQueueResult> {
    /*
     * 既存drainが実行中なら、
     * 経過時間に関係なく2本目を開始しない。
     *
     * timeout後も元のPromise自体はキャンセルされないため、
     * ロックだけを失効させると多重drainになる。
     */
    const evidenceHeld = isQueueEvidenceUploadHeld(input.userId);
    if (evidenceHeld || await isAccountDeletionPending(input.userId) || drainQueueState) {
        return {
            pendingCount: 0,
            processedCount: 0,
            sentCount: 0,
            duplicateCount: 0,
            skippedCount: 0,
            failedCount: 0,
            timedOutCount: 0,
            durationMs: 0,
            stopReason: evidenceHeld ? "queueEvidenceUploadHeld" : "alreadyRunning",
        };
    }

    const executionId = nextDrainExecutionId;
    nextDrainExecutionId += 1;

    const currentPromise = drainLocationQueue(input);

    drainQueueState = {
        promise: currentPromise,
        startedAtMs: Date.now(),
        executionId,
    };

    try {
        return await currentPromise;
    } finally {
        /*
         * 自分自身のdrainだけロック解除する。
         */
        if (drainQueueState?.executionId === executionId) {
            drainQueueState = null;
        }
    }
}

export async function drainLocationQueueRepeatedly(
    input: DrainLocationQueueInput & {
        maxIterations?: number;
    },
): Promise<DrainLocationQueueRepeatedResult> {
    const maxIterations =
        typeof input.maxIterations === "number" &&
        Number.isFinite(input.maxIterations)
            ? Math.max(1, Math.min(Math.trunc(input.maxIterations), 50))
            : 20;

    let iterationCount = 0;
    let processedCount = 0;
    let sentCount = 0;
    let duplicateCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let timedOutCount = 0;
    /*
     * どこかのiterationでFreeプラン上限へ到達したか。
     *
     * 上限到達後も残っているSQLite pendingを
     * planLimitReachedとして処理し切るために保持する。
     */
    let sawPlanLimitReached = false;

    let stopReason: DrainLocationQueueRepeatedResult["stopReason"] =
        "completed";

    const maxItems = resolveQueueUploadMaxItems(input.maxItems);

    for (let index = 0; index < maxIterations; index += 1) {
        const result = await drainLocationQueueSafely(input);

        iterationCount += 1;
        processedCount += result.processedCount;
        sentCount += result.sentCount;
        duplicateCount += result.duplicateCount;
        skippedCount += result.skippedCount;
        failedCount += result.failedCount;
        timedOutCount += result.timedOutCount;

        if (result.stopReason === "empty") {
            stopReason = sawPlanLimitReached ? "planLimitReached" : "empty";

            break;
        }

        if (
            result.stopReason === "queueEvidenceUploadHeld" ||
            result.stopReason === "alreadyRunning" ||
            result.stopReason === "createFailed"
        ) {
            stopReason = result.stopReason;
            break;
        }

        /*
         * FG/BGのLocationLog保存とロックが競合した場合。
         *
         * SQLite rowはpendingのままなので、
         * 少し待って次iterationで再試行する。
         */
        if (result.stopReason === "startBoundaryReviewPending") { stopReason = "startBoundaryReviewPending"; break; }
        if (result.stopReason === "stoppedSessionReviewPending") { stopReason = "stoppedSessionReviewPending"; break; }
        if (result.stopReason === "qualityReviewPending") { stopReason = "qualityReviewPending"; break; }
        if (result.stopReason === "locationSaveLockBusy") {
            stopReason = "locationSaveLockBusy";

            if (index === maxIterations - 1) {
                break;
            }

            await delay(100);
            continue;
        }

        /*
         * Freeプラン上限へ到達した場合。
         *
         * Cloudへのcreateはこれ以上行わないが、
         * SQLite内に残っている上限超過rowを
         * skippedへ移すため、pendingが残る可能性がある間は
         * 次iterationへ進む。
         */
        if (result.stopReason === "planLimitReached") {
            sawPlanLimitReached = true;
            stopReason = "planLimitReached";

            /*
             * 今回取得した件数がmaxItems未満なら、
             * 現在対象となるpendingは処理し切ったと判断する。
             */
            if (result.pendingCount < maxItems) {
                break;
            }

            if (index === maxIterations - 1) {
                break;
            }

            await delay(100);
            continue;
        }

        /*
         * timeoutした1行のために、
         * キュー全体の書き出しを止めない。
         */
        if (result.stopReason === "createTimedOut") {
            stopReason = "createTimedOut";

            if (index === maxIterations - 1) {
                break;
            }

            await delay(100);
            continue;
        }

        /*
         * 1回のdrainの時間予算を使い切っただけなら、
         * 次iterationで残りを続行する。
         */
        if (result.stopReason === "timeBudgetExceeded") {
            stopReason = "timeBudgetExceeded";

            if (index === maxIterations - 1) {
                break;
            }

            await delay(100);
            continue;
        }

        /*
         * 取得件数が上限未満なら、
         * 現時点の対象キューを処理し終えたと判断する。
         */
        if (result.pendingCount < maxItems) {
            stopReason = "completed";
            break;
        }

        if (index === maxIterations - 1) {
            stopReason = "maxIterationsReached";
            break;
        }

        /*
         * UIスレッドを長時間連続占有しないよう、
         * 次のキュー処理まで少し待つ。
         */
        await delay(100);
    }

    let remainingPendingCount: number | null = null;

    try {
        const summary = await getLocationQueueStatusSummary({
            userId: input.userId,
            recordingSessionId: input.recordingSessionId,
        });

        remainingPendingCount = summary.pendingCount;
    } catch (error) {
        console.error("Read remaining SQLite queue count error:", error);
    }

    return {
        iterationCount,
        processedCount,
        sentCount,
        duplicateCount,
        skippedCount,
        failedCount,
        timedOutCount,
        remainingPendingCount,
        stopReason,
    };
}

function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
    });
}

async function drainLocationQueue(
    input: DrainLocationQueueInput,
): Promise<DrainLocationQueueResult> {
    const startedAtMs = Date.now();

    const deadlineAtMs = startedAtMs + SQLITE_QUEUE_UPLOAD_TIME_BUDGET_MS;

    const maxItems = resolveQueueUploadMaxItems(input.maxItems);

    let processedCount = 0;
    let sentCount = 0;
    let duplicateCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let timedOutCount = 0;
    /*
     * このdrain中にFreeプラン上限へ到達したか。
     *
     * 1000件目そのものは保存し、
     * それ以降のSQLite rowはCloudへ送らずskippedにする。
     */
    let planLimitReached = false;

    let stopReason: DrainLocationQueueResult["stopReason"] = "completed";

    // The journal survives clearing the active plan state and restarting the app.
    const lifecycle = await recordingLifecycle.read(input.userId, input.recordingSessionId);
    const recordingStartedAt = lifecycle?.startedAtMs != null && Number.isFinite(lifecycle.startedAtMs)
        ? new Date(lifecycle.startedAtMs).toISOString()
        : matchingRecordingStart(input.recordingSessionId, await getRecordingPlanLimitState());
    let startBoundaryHeldCount = 0;
    const queueRead = { userId: input.userId, recordingSessionId: input.recordingSessionId,
        olderThanMs: input.forceIncludeRecent ? Date.now() : Date.now() - SQLITE_QUEUE_UPLOAD_MIN_AGE_MS, limit: maxItems };
    const selection = ENABLE_LOCATION_QUALITY_REVIEW || recordingStartedAt ? await collectNonHeldRows({
        fetch: after => getPendingLocationQueueRows({ ...queueRead, after }),
        isHeld: async row => {
            if (isBeforeRecordingStart(row.recorded_at_ms, recordingStartedAt)) {
                startBoundaryHeldCount++;
                return true; // Preserve the row, but do not starve later eligible rows.
            }
            return ENABLE_LOCATION_QUALITY_REVIEW && await hasPendingLocationQualityReview({
                userId: row.user_id, sessionId: row.recording_session_id,
                latitude: row.latitude, longitude: row.longitude, recordedAtMs: row.recorded_at_ms });
        },
        limit: maxItems, deadlineAtMs, now: Date.now,
    }) : { rows: await getPendingLocationQueueRows(queueRead), heldCount: 0 };
    const pendingRows = selection.rows;

    if (pendingRows.length === 0) {
        return {
            pendingCount: selection.heldCount,
            processedCount: 0,
            sentCount: 0,
            duplicateCount: 0,
            skippedCount: 0,
            failedCount: 0,
            timedOutCount: 0,
            durationMs: Date.now() - startedAtMs,
            stopReason: startBoundaryHeldCount ? "startBoundaryReviewPending" : selection.heldCount ? "qualityReviewPending" : "empty",
        };
    }

    let lastAcceptedLocation: AcceptedLocation | null = null;

    for (const row of pendingRows) {
        if (Date.now() >= deadlineAtMs) {
            stopReason = "timeBudgetExceeded";
            break;
        }

        if (isBeforeRecordingStart(row.recorded_at_ms, recordingStartedAt)) {
            stopReason = "startBoundaryReviewPending";
            break; // Retain pending payload and status; do not reinterpret an old fix as current.
        }
        processedCount += 1;
        if (!mayReplayStoppedPoint(await recordingLifecycle.read(row.user_id,row.recording_session_id),row.recorded_at_ms)) {
            stopReason = "stoppedSessionReviewPending";
            break; // Keep the pending row and its payload; never classify/skip/delete it.
        }

        if (await isLocationQueueSessionDiscarded(row.user_id, row.recording_session_id)) {
            await markLocationQueueRowSkipped(row.location_log_id, "SESSION_DISCARDED");
            skippedCount += 1;
            continue;
        }

        const sharedOwners = resolveSharedOwners(
            row.shared_owners_json,
            input.fallbackSharedOwners,
        );

        /*
         * SQLite rowでもForeground / Backgroundと同じ
         * deterministic LocationLog IDを使用する。
         */
        const locationLogId =
            row.location_log_id || createLocationLogId(row.location_unique_key);

        /*
         * Foreground / Background / SQLite queueの
         * ポイント予約とLocationLog.createを
         * 同じセッション単位のロックで排他する。
         */
        const lockScopeKey = createLocationSaveLockScopeKey(
            row.user_id,
            row.recording_session_id,
        );

        const lock = await acquireLocationSaveLock(lockScopeKey);

        if (!lock) {
            console.log(
                "[SubscriptionPlanLimit] SQLite queue location save lock busy:",
                {
                    recordingSessionId: row.recording_session_id,
                    locationLogId,
                    recordedAt: row.recorded_at,
                },
            );

            /*
             * rowはpendingのまま残す。
             * 次iteration / 次callbackで再試行する。
             */
            stopReason = "locationSaveLockBusy";
            break;
        }

        const lockAcquiredAtMs = Date.now();
        let reservationCreated = false;
        let reservationReachedLimit = false;

        try {
            // Re-read after acquiring the same lock used by foreground/background writes.
            const lookupStartedAtMs = Date.now();
            let previous: PendingLocationQueueRow | null;
            try {
                previous = await getLatestAcceptedLocationQueueRow({
                    userId: row.user_id, recordingSessionId: row.recording_session_id,
                    atOrBeforeMs: row.recorded_at_ms,
                });
            } catch (error) {
                observeLocationDecision(() => ({ path: "sqlite-queue", stage: "decision",
                    userId: row.user_id, sessionId: row.recording_session_id, pointId: locationLogId,
                    point: { latitude: row.latitude, longitude: row.longitude, recordedAtMs: row.recorded_at_ms },
                    lookup: { status: "read-error", atOrBeforeMs: row.recorded_at_ms, returnedCount: null,
                        startedAtMs: lookupStartedAtMs, completedAtMs: Date.now() },
                    timing: { lockAcquiredAtMs }, reason: "baseline-lookup-read-error" }));
                throw error;
            }
            const lookupCompletedAtMs = Date.now();
            let shared: AcceptedLocation | null = null;
            let sharedReadStatus: "found" | "not-found" | "read-error" = "not-found";
            try {
                shared = await acceptedLocationBaselines.read(row.user_id, row.recording_session_id);
                sharedReadStatus = shared ? "found" : "not-found";
            } catch (error) { sharedReadStatus = "read-error"; console.error("Read accepted baseline cache failed:", error); }
            const previousInBatch = lastAcceptedLocation;
            lastAcceptedLocation = selectAcceptedBaseline(row.recorded_at_ms,
                lastAcceptedLocation, previous ? toAcceptedLocation(previous) : null, shared);
            const reviewPoint = { userId: row.user_id, sessionId: row.recording_session_id,
                latitude: row.latitude, longitude: row.longitude, recordedAtMs: row.recorded_at_ms };
            // Keep the original queue row pending. A new baseline cannot silently undo a quality hold.
            if (await hasPendingLocationQualityReview(reviewPoint)) continue;
            const skipReason = evaluateQueueLocationSkipReason(row, lastAcceptedLocation, input.intervalMs, input.distanceMeters);
            observeLocationDecision(() => ({
                path: "sqlite-queue", stage: "decision", userId: row.user_id,
                sessionId: row.recording_session_id, pointId: locationLogId,
                point: { latitude: row.latitude, longitude: row.longitude, recordedAtMs: row.recorded_at_ms,
                    accuracy: row.accuracy, speed: row.speed },
                receivedAtMs: Date.parse(row.received_at),
                baseline: lastAcceptedLocation ? { ...lastAcceptedLocation, recordedAtMs: lastAcceptedLocation.recordedAt } : null,
                baselineCandidates: [
                    { name: "previous-in-batch", point: previousInBatch ? { ...previousInBatch, recordedAtMs: previousInBatch.recordedAt } : null },
                    { name: "accepted-predecessor", point: previous ? { latitude: previous.latitude, longitude: previous.longitude, recordedAtMs: previous.recorded_at_ms } : null },
                    { name: "shared", point: shared ? { ...shared, recordedAtMs: shared.recordedAt } : null },
                ],
                lookup: { status: previous ? "found" : "not-found", atOrBeforeMs: row.recorded_at_ms,
                    returnedCount: previous ? 1 : 0, sharedReadStatus, selectedQueueStatus: previous?.queue_status,
                    startedAtMs: lookupStartedAtMs, completedAtMs: lookupCompletedAtMs },
                timing: { lockAcquiredAtMs },
                reason: skipReason ?? "eligible-before-plan-reservation",
                intervalMs: input.intervalMs, distanceMeters: input.distanceMeters,
            }));
            if (skipReason === "abnormalSpeed") {
                await holdAbnormalLocationForReview(reviewPoint);
                if (await hasPendingLocationQualityReview(reviewPoint)) continue;
            }
            if (skipReason) {
                await markLocationQueueRowSkipped(row.location_log_id, skipReason);
                skippedCount += 1;
                continue;
            }
            /*
             * LocationLog.createより先にポイント枠を確保する。
             *
             * reserveRecordingPlanPoint()内では、
             * ・Free 2時間制限
             * ・Free 1000ポイント制限
             * の両方が評価される。
             *
             * recorded_at_msを渡すことで、
             * SQLiteへの保存時刻ではなく
             * 実際の位置取得時刻を基準に2時間制限を判定する。
             */
            const reservation = await reserveRecordingPlanPoint(
                row.recording_session_id,
                locationLogId,
                row.recorded_at_ms,
            );

            if (!reservation.allowed) {
                /*
                 * 上限を超えたSQLite rowは、
                 * 後日plan stateが消えた後に再送されないよう
                 * pendingのまま残さずskippedへ移す。
                 */
                await markLocationQueueRowSkipped(
                    row.location_log_id,
                    `subscriptionPlanLimitReached:${reservation.reason ?? "POINTS"}`,
                );

                skippedCount += 1;
                planLimitReached = true;

                console.log(
                    "[SubscriptionPlanLimit] SQLite queue save blocked:",
                    {
                        recordingSessionId: row.recording_session_id,
                        locationLogId,
                        recordedAt: row.recorded_at,
                        reason: reservation.reason ?? "POINTS",
                        reservedPointCount:
                            reservation.state?.reservedLocationLogIds.length ??
                            null,
                    },
                );

                /*
                 * continueして同じbatch内の後続rowも処理する。
                 *
                 * reservation側がlimitReached状態なので、
                 * 後続rowがCloudへcreateされることはない。
                 */
                continue;
            }

            reservationCreated = !reservation.alreadyReserved;

            reservationReachedLimit = reservation.reachedByThisReservation;

            /*
             * 今回のreservationで1000ポイントへ到達した場合でも、
             * 1000件目そのものは保存する。
             */
            if (reservationReachedLimit) {
                planLimitReached = true;
            }

            const remainingBudgetMs = deadlineAtMs - Date.now();

            if (remainingBudgetMs <= SQLITE_QUEUE_MIN_CREATE_TIMEOUT_MS) {
                /*
                 * createを開始していないので、
                 * 今回新規に確保したreservationは戻してよい。
                 */
                if (reservationCreated) {
                    try {
                        await releaseRecordingPlanPointReservation(
                            row.recording_session_id,
                            locationLogId,
                        );

                        /*
                         * 今回のreservationで上限へ到達していたが、
                         * create開始前にreservationを戻した場合は、
                         * 実際にはまだ上限へ到達していない。
                         */
                        if (reservationReachedLimit) {
                            planLimitReached = false;
                            reservationReachedLimit = false;
                        }
                    } catch (reservationReleaseError) {
                        console.error(
                            "[SubscriptionPlanLimit] Release SQLite reservation before create error:",
                            reservationReleaseError,
                        );
                    }
                }

                stopReason = "timeBudgetExceeded";
                break;
            }

            const createTimeoutMs = Math.min(
                SQLITE_QUEUE_CREATE_TIMEOUT_MS,
                remainingBudgetMs,
            );

            const createResult = await createLocationLogWithAuthRetry(
                {
                    id: locationLogId,
                    userId: row.user_id,
                    latitude: row.latitude,
                    longitude: row.longitude,
                    accuracy: row.accuracy,
                    recordedAt: row.recorded_at,
                    memo: "自動記録",
                    recordingSessionId: row.recording_session_id,
                    source: row.source,
                    sharedOwners,
                    locationUniqueKey: row.location_unique_key,
                },
                createTimeoutMs,
                deadlineAtMs,
            );

            if (createResult.errors) {
                /*
                 * deterministic IDが既にCloudに存在する場合。
                 *
                 * Cloud上には既に1ポイント存在するため、
                 * reservationは解除しない。
                 */
                if (isDuplicateLocationCreateError(createResult.errors)) {
                    await markLocationQueueRowDuplicate(row.location_log_id);

                    duplicateCount += 1;
                    lastAcceptedLocation = toAcceptedLocation(row);

                    /*
                     * このreservationで1000件へ到達した場合も、
                     * duplicateでCloud上にポイントが存在するため
                     * 上限到達状態を維持する。
                     */
                    if (reservationReachedLimit) {
                        planLimitReached = true;

                        console.log(
                            "[SubscriptionPlanLimit] SQLite queue point limit reached by duplicate:",
                            {
                                recordingSessionId: row.recording_session_id,
                                locationLogId,
                                recordedAt: row.recorded_at,
                            },
                        );
                    }

                    continue;
                }

                /*
                 * result.errorsとして明示的にcreate失敗した場合は、
                 * Cloudへ保存されなかったことが確定しているので
                 * 今回新規確保したreservationを戻す。
                 */
                if (reservationCreated) {
                    try {
                        await releaseRecordingPlanPointReservation(
                            row.recording_session_id,
                            locationLogId,
                        );

                        /*
                         * createが明示的に失敗し、
                         * reservationも正常に解除できたので、
                         * 今回の地点による上限到達は取り消す。
                         */
                        if (reservationReachedLimit) {
                            planLimitReached = false;
                            reservationReachedLimit = false;
                        }
                    } catch (reservationReleaseError) {
                        console.error(
                            "[SubscriptionPlanLimit] Release SQLite reservation error:",
                            reservationReleaseError,
                        );
                    }
                }

                const errorMessage = stringifyError(createResult.errors);

                await markLocationQueueRowFailed(
                    row.location_log_id,
                    errorMessage,
                );

                failedCount += 1;
                stopReason = "createFailed";
                break;
            }

            /*
             * create成功後だけsentにする。
             */
            await markLocationQueueRowSent(row.location_log_id);

            sentCount += 1;
            lastAcceptedLocation = toAcceptedLocation(row);

            if (reservationReachedLimit) {
                console.log(
                    "[SubscriptionPlanLimit] SQLite queue point limit reached:",
                    {
                        recordingSessionId: row.recording_session_id,
                        locationLogId,
                        recordedAt: row.recorded_at,
                        reason: "POINTS",
                    },
                );
            }

            /*
             * LocationLogは既に作成済みなので、
             * 継続件数更新に失敗してもキューをpendingへ戻さない。
             *
             * SQLite queue自体から3分継続確認タイムアウトは
             * 開始しない。
             */
            try {
                await incrementRecordingContinuationPointCount(
                    row.recording_session_id,
                    Date.now(),
                    {
                        startConfirmationTimeout: false,
                    },
                );
            } catch (continuationError) {
                console.error(
                    "SQLite queue continuation update failed:",
                    continuationError,
                );
            }
        } catch (error) {
            /*
             * throwされた場合は通信結果が不明な可能性がある。
             *
             * timeout後にCloud側でcreate成功しているケースを考慮し、
             * reservationは解除しない。
             */
            if (isDuplicateLocationCreateError(error)) {
                await markLocationQueueRowDuplicate(row.location_log_id);

                duplicateCount += 1;
                lastAcceptedLocation = toAcceptedLocation(row);

                if (reservationReachedLimit) {
                    planLimitReached = true;

                    console.log(
                        "[SubscriptionPlanLimit] SQLite queue point limit reached by duplicate exception:",
                        {
                            recordingSessionId: row.recording_session_id,
                            locationLogId,
                            recordedAt: row.recorded_at,
                        },
                    );
                }

                continue;
            }

            const errorMessage = stringifyError(error);

            await markLocationQueueRowFailed(row.location_log_id, errorMessage);

            failedCount += 1;

            if (isQueueOperationTimeoutError(error)) {
                timedOutCount += 1;
                stopReason = "createTimedOut";

                console.warn("SQLite queue LocationLog create timed out:", {
                    locationLogId,
                    locationUniqueKey: row.location_unique_key,
                    recordingSessionId: row.recording_session_id,
                    recordedAt: row.recorded_at,
                    operationName: error.operationName,
                    timeoutMs: error.timeoutMs,
                    sendAttemptCount: row.send_attempt_count + 1,
                });
            } else {
                stopReason = "createFailed";

                console.error("SQLite queue LocationLog create failed:", {
                    locationLogId,
                    locationUniqueKey: row.location_unique_key,
                    recordingSessionId: row.recording_session_id,
                    recordedAt: row.recorded_at,
                    errorMessage,
                    sendAttemptCount: row.send_attempt_count + 1,
                });
            }

            /*
             * 通信障害時に続けてcreateを連打しない。
             */
            break;
        } finally {
            /*
             * FG/BG/SQLite共通のLocationSaveLockは、
             * success / duplicate / error / continue / break
             * のすべてで必ず解除する。
             */
            try {
                await releaseLocationSaveLock(lock);
            } catch (releaseError) {
                console.error(
                    "Release SQLite queue location save lock error:",
                    releaseError,
                );
            }
        }
    }

    if (planLimitReached && stopReason === "completed") {
        stopReason = "planLimitReached";
    }

    return {
        pendingCount: pendingRows.length + selection.heldCount,
        processedCount,
        sentCount,
        duplicateCount,
        skippedCount,
        failedCount,
        timedOutCount,
        durationMs: Date.now() - startedAtMs,
        stopReason,
    };
}

function evaluateQueueLocationSkipReason(
    row: PendingLocationQueueRow,
    lastAcceptedLocation: AcceptedLocation | null,
    intervalMs: number,
    distanceMeters: number,
): string | null {
    if (!Number.isFinite(row.latitude) || !Number.isFinite(row.longitude)) {
        return "invalidCoordinate";
    }

    if (isLowAccuracyLocation(row.accuracy)) {
        return "lowAccuracy";
    }

    if (!lastAcceptedLocation) {
        return null;
    }

    if (
        isAbnormalSpeedLocation(
            lastAcceptedLocation,
            row.latitude,
            row.longitude,
            row.recorded_at_ms,
        )
    ) {
        return "abnormalSpeed";
    }

    if (
        isExactDuplicateLocation(
            lastAcceptedLocation,
            row.latitude,
            row.longitude,
            row.recorded_at_ms,
        )
    ) {
        return "exactDuplicate";
    }

    if (
        isNearDuplicateLocation(
            lastAcceptedLocation,
            row.latitude,
            row.longitude,
            row.recorded_at_ms,
        )
    ) {
        return "nearDuplicate";
    }

    const elapsedMs = row.recorded_at_ms - lastAcceptedLocation.recordedAt;

    if (elapsedMs <= 0) {
        return "nonIncreasingRecordedAt";
    }

    const distance = calculateDistanceMeters(
        lastAcceptedLocation.latitude,
        lastAcceptedLocation.longitude,
        row.latitude,
        row.longitude,
    );

    if (elapsedMs >= intervalMs || distance >= distanceMeters) {
        return null;
    }

    return "saveConditionNotMet";
}

type QueueLocationLogCreateInput = {
    id: string;
    userId: string;
    latitude: number;
    longitude: number;
    accuracy: number | null;
    recordedAt: string;
    memo: string;
    recordingSessionId: string;
    source: string;
    sharedOwners?: string[];
    locationUniqueKey: string;
};

async function createLocationLogWithAuthRetry(
    input: QueueLocationLogCreateInput,
    createTimeoutMs: number,
    deadlineAtMs: number,
): Promise<any> {
    let firstResult: any;

    try {
        firstResult = await withTimeout(
            createLocationLog(input),
            getRemainingQueueOperationTimeoutMs(deadlineAtMs, createTimeoutMs),
            "SQLite queue LocationLog.create",
        );
    } catch (error) {
        /*
         * createのタイムアウトは認証エラーではないため、
         * 認証更新を実行せず、そのまま呼び出し元へ返す。
         */
        if (isQueueOperationTimeoutError(error)) {
            throw error;
        }

        if (!isUnauthorizedError(error)) {
            throw error;
        }

        await withTimeout(
            fetchAuthSession({
                forceRefresh: true,
            }),
            getRemainingQueueOperationTimeoutMs(
                deadlineAtMs,
                SQLITE_QUEUE_AUTH_REFRESH_TIMEOUT_MS,
            ),
            "SQLite queue auth force refresh",
        );

        return withTimeout(
            createLocationLog(input),
            getRemainingQueueOperationTimeoutMs(deadlineAtMs, createTimeoutMs),
            "SQLite queue LocationLog.create retry",
        );
    }

    if (!firstResult.errors || !isUnauthorizedError(firstResult.errors)) {
        return firstResult;
    }

    await withTimeout(
        fetchAuthSession({
            forceRefresh: true,
        }),
        getRemainingQueueOperationTimeoutMs(
            deadlineAtMs,
            SQLITE_QUEUE_AUTH_REFRESH_TIMEOUT_MS,
        ),
        "SQLite queue auth force refresh",
    );

    return withTimeout(
        createLocationLog(input),
        getRemainingQueueOperationTimeoutMs(deadlineAtMs, createTimeoutMs),
        "SQLite queue LocationLog.create retry",
    );
}

function getRemainingQueueOperationTimeoutMs(
    deadlineAtMs: number,
    preferredTimeoutMs: number,
): number {
    const remainingMs = deadlineAtMs - Date.now();

    if (remainingMs <= 0) {
        throw new QueueOperationTimeoutError(
            "SQLite queue time budget",
            SQLITE_QUEUE_UPLOAD_TIME_BUDGET_MS,
        );
    }

    return Math.max(1, Math.min(preferredTimeoutMs, remainingMs));
}

function resolveSharedOwners(
    sharedOwnersJson: string | null,
    fallbackSharedOwners?: string[],
): string[] | undefined {
    if (sharedOwnersJson) {
        try {
            const parsed = JSON.parse(sharedOwnersJson);

            if (Array.isArray(parsed)) {
                const values = parsed.filter(
                    (value): value is string =>
                        typeof value === "string" && value.length > 0,
                );

                if (values.length > 0) {
                    return Array.from(new Set(values));
                }
            }
        } catch {
            // fallbackへ進む
        }
    }

    const fallback = fallbackSharedOwners?.filter(Boolean) ?? [];

    return fallback.length > 0 ? Array.from(new Set(fallback)) : undefined;
}

function toAcceptedLocation(row: PendingLocationQueueRow): AcceptedLocation {
    return {
        latitude: row.latitude,
        longitude: row.longitude,
        recordedAt: row.recorded_at_ms,
    };
}

function isUnauthorizedError(error: unknown): boolean {
    const text = stringifyError(error).toLowerCase();

    return (
        text.includes("unauthorized") ||
        text.includes("not authorized") ||
        text.includes("unauthenticated") ||
        text.includes("401")
    );
}

function stringifyError(error: unknown): string {
    if (typeof error === "string") {
        return error;
    }

    try {
        const serialized = JSON.stringify(error);

        return serialized ?? String(error);
    } catch {
        return String(error);
    }
}

async function withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    operationName: string,
): Promise<T> {
    const safeTimeoutMs = Math.max(1, Math.trunc(timeoutMs));

    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const scheduledAtMs = Date.now();
    const expectedFireAtMs = scheduledAtMs + safeTimeoutMs;

    console.log("[QUEUE_TIMER_SCHEDULED]", {
        runtimeBootId: QUEUE_RUNTIME_BOOT_ID,
        operationName,
        timeoutMs: safeTimeoutMs,
        scheduledAtMs,
        scheduledAt: new Date(scheduledAtMs).toISOString(),
        expectedFireAtMs,
        expectedFireAt: new Date(expectedFireAtMs).toISOString(),
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
            const actuallyFiredAtMs = Date.now();

            console.log("[QUEUE_TIMER_FIRED]", {
                runtimeBootId: QUEUE_RUNTIME_BOOT_ID,
                operationName,
                timeoutMs: safeTimeoutMs,
                scheduledAtMs,
                scheduledAt: new Date(scheduledAtMs).toISOString(),
                expectedFireAtMs,
                expectedFireAt: new Date(expectedFireAtMs).toISOString(),
                actuallyFiredAtMs,
                actuallyFiredAt: new Date(actuallyFiredAtMs).toISOString(),
                timerDriftMs: actuallyFiredAtMs - expectedFireAtMs,
            });

            reject(
                new QueueOperationTimeoutError(operationName, safeTimeoutMs),
            );
        }, safeTimeoutMs);
    });

    try {
        return await Promise.race([promise, timeoutPromise]);
    } finally {
        if (timeoutId !== null) {
            clearTimeout(timeoutId);

            const clearedAtMs = Date.now();

            console.log("[QUEUE_TIMER_CLEARED]", {
                runtimeBootId: QUEUE_RUNTIME_BOOT_ID,
                operationName,
                timeoutMs: safeTimeoutMs,
                scheduledAtMs,
                expectedFireAtMs,
                clearedAtMs,
                clearedAt: new Date(clearedAtMs).toISOString(),
                elapsedMs: clearedAtMs - scheduledAtMs,
            });
        }
    }
}
