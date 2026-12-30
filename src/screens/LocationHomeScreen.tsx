import { recordingLifecycle } from "../services/recordingLifecycleService";
import type { RecordingLifecycleReceipt } from "../services/recordingLifecycleCore";
import { dismissEmptyPendingSave, ensureSessionStopped, hasSessionSummary, retryRecordingStop } from "../services/recordingLifecycleRecoveryService";
import { planStopReceipts } from "../services/recordingFinalizationService";
import { requestDiscardStep } from "../services/discardRequest";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { signOut, getCurrentUser } from "aws-amplify/auth";
import { Hub } from "aws-amplify/utils";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    ActivityIndicator,
    Alert,
    Linking,
    Animated,
    AppState,
    Image,
    KeyboardAvoidingView,
    Keyboard,
    Modal,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    TextInput,
    View,
} from "react-native";

import AsyncStorage from "@react-native-async-storage/async-storage";
import { useFocusEffect } from "@react-navigation/native";
import { getUrl } from "aws-amplify/storage";
import { useTour, useTourTarget } from "guideway";
import * as Location from "expo-location";
import { useForegroundLocationRecorder } from "../hooks/useForegroundLocationRecorder";
import {
    canStartMonthlyActivity,
    getSubscriptionPlanLimits,
    isRecordingDistanceAllowed,
    isRecordingIntervalAllowed,
} from "../config/subscriptionPlan";
import { useSubscription } from "../hooks/useSubscription";
import { client } from "../lib/client";
import type { RootStackParamList } from "../navigation/RootNavigator";
import {
    getBackgroundLocationTaskHeartbeatStatus,
    getBackgroundRecordingStatus,
    isBackgroundLocationDisclosureDeclined,
    isBackgroundLocationPermissionError,
    isForegroundLocationPermissionError,
    stopBackgroundLocationRecording,
    type BackgroundLocationHeartbeatStatus,
} from "../services/backgroundLocationService";
import {
    discardLocationQueueSession,
    requestLocationQueueSessionDiscard,
    isLocationQueueSessionDiscarded,
    listPendingLocationQueueDiscards,
    debugPrintLocationQueueRecoverySummary,
    debugPrintLocationQueueSkipReasons,
    debugPrintSaveConditionNotMetDetails,
    debugPrintSaveThresholdTimeline,
} from "../services/locationLocationQueueService";
import {
    clearRecordingContinuationState,
    getRecordingContinuationState,
} from "../services/recordingContinuationService";
import {
    type AutoActivityReclassificationProgress,
    type RecordingSessionBackfillProgress,
    backfillRecordingSessionsFromLocationLogs,
    recalculateCurrentUserSubscriptionUsage,
    recalculateCurrentUserActivityAggregates,
    reclassifyCurrentUserAutoActivitySessions,
    upsertRecordingSessionSummary,
} from "../services/recordingSessionService";
import {
    ensureUserProfile,
    findExistingUserProfile,
    getCurrentUserProfile,
    updateCurrentUserAppUsage,
} from "../services/userProfileService";
import { createMonthKey } from "../services/userActivityAggregationService";
import { exportAdminQueueEvidence, exportHeadlessDiagnosticLog, exportSaveStateDiagnostic, isAdminQueueEvidenceEnabled } from "../services/headlessDiagnosticExportService";
import { isQueueEvidenceUploadHeld, releaseQueueEvidenceUpload } from "../services/locationLogWriteService";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { ComponentProps } from "react";
import {
    checkAppVersion,
    openCurrentStore,
    type AppVersionCheckResult,
} from "../services/appVersionService";
import {
    getBackgroundTaskStageDiagnostic,
    type BackgroundTaskStageDiagnostic,
} from "../tasks/backgroundLocationTask";
import {
    changeLiveLocationSharing,
    getLiveLocationSharingState,
} from "../services/liveLocationMutationService";

import { saveBackgroundShareRevision } from "../services/backgroundLocationService";

type Props = NativeStackScreenProps<RootStackParamList, "LocationHome">;

type AppButtonProps = {
    title: string;
    onPress: () => void;
    disabled?: boolean;
    backgroundColor?: string;
};

type UserProfileItem = {
    id: string;
    userId: string;
    email?: string | null;
    displayName?: string | null;
    ownerValue?: string | null;
    searchText?: string | null;
    iconImagePath?: string | null;
};

type LocationLogListResult = {
    data?: any[] | null;
    errors?: unknown;
    nextToken?: string | null;
};

const LOCATION_HOME_SETTINGS_STORAGE_KEY = "location-tracker-home-settings";

type SavedLocationHomeSettings = {
    version?: number;
    recordIntervalMs?: number;
    recordDistanceMeters?: number;
    selectedLiveShareUsers?: UserProfileItem[];
};

type ShareCandidateItem = {
    userId: string;
    ownerValue: string;
    displayName?: string | null;
    email?: string | null;
    iconImagePath?: string | null;
};

type ShareCandidateQueryResult = {
    data?: (ShareCandidateItem | null)[] | null;
    errors?: readonly unknown[];
};

type MaterialCommunityIconName = ComponentProps<
    typeof MaterialCommunityIcons
>["name"];

const LOCATION_HOME_SETTINGS_VERSION = 2;
const DEFAULT_RECORD_DISTANCE_METERS = 50;

// 現在地の記録と保存を行うホーム画面コンポーネント
export default function LocationHomeScreen({ navigation, route }: Props) {
    const { start: startTour } = useTour();

    const homeScrollRef = useRef<ScrollView>(null);

    const autoRecordingTourRef = useTourTarget("home-auto-recording", {
        scrollRef: homeScrollRef,
    });

    const recordingMapTourRef = useTourTarget("home-recording-map", {
        scrollRef: homeScrollRef,
    });

    const activityHistoryTourRef = useTourTarget("home-activity-history", {
        scrollRef: homeScrollRef,
    });

    const sharingTourRef = useTourTarget("home-sharing", {
        scrollRef: homeScrollRef,
    });

    const [loginUserName, setLoginUserName] = useState("ユーザー");
    const [loginUserIconUrl, setLoginUserIconUrl] = useState<string | null>(
        null,
    );
    const [isAdmin, setIsAdmin] = useState(false);
    const [appVersionCheckResult, setAppVersionCheckResult] =
        useState<AppVersionCheckResult | null>(null);

    const [updateCardDismissed, setUpdateCardDismissed] = useState(false);

    const { tier: subscriptionTier } = useSubscription();
    const monthlyActivityLimit =
        getSubscriptionPlanLimits(subscriptionTier).maxMonthlyActivities;

    const RECORD_INTERVAL_OPTIONS = [
        { label: "10秒", value: 10 * 1000 },
        { label: "30秒", value: 30 * 1000 },
        { label: "1分", value: 60 * 1000 },
        { label: "3分", value: 3 * 60 * 1000 },
        { label: "5分", value: 5 * 60 * 1000 },
    ];

    const DISTANCE_OPTIONS = [
        { label: "10m", value: 10 },
        { label: "20m", value: 20 },
        { label: "50m", value: 50 },
        { label: "100m", value: 100 },
    ];

    const [recordIntervalMs, setRecordIntervalMs] = useState(30 * 1000);
    const [recordDistanceMeters, setRecordDistanceMeters] = useState(50);
    /*
     * subscription再評価によって記録中の設定値を書き換えないためのref。
     *
     * 実際の値はuseForegroundLocationRecorder()呼び出し後に同期する。
     */
    const [hasLoadedSavedHomeSettings, setHasLoadedSavedHomeSettings] =
        useState(false);

    const [liveShareModalVisible, setLiveShareModalVisible] = useState(false);
    const [liveShareSearchText, setLiveShareSearchText] = useState("");
    const [liveShareUsers, setLiveShareUsers] = useState<UserProfileItem[]>([]);
    const signingOutRef = useRef(false);
    const pendingShareIconsRef = useRef(new Set<Promise<void>>());
    const [selectedLiveShareUsers, setSelectedLiveShareUsers] = useState<
        UserProfileItem[]
    >([]);
    const [liveShareUserIconUrls, setLiveShareUserIconUrls] = useState<
        Record<string, string | null>
    >({});
    const [draftLiveShareUsers, setDraftLiveShareUsers] = useState<
        UserProfileItem[]
    >([]);

    const [loadingLiveShareUsers, setLoadingLiveShareUsers] = useState(false);
    const [liveShareStatusMessage, setLiveShareStatusMessage] = useState("");
    const [planLimitStatusMessage, setPlanLimitStatusMessage] = useState("");
    const [backfillingSessions, setBackfillingSessions] = useState(false);
    const [reclassifyingAutoSessions, setReclassifyingAutoSessions] =
        useState(false);
    const [autoReclassificationProgress, setAutoReclassificationProgress] =
        useState<AutoActivityReclassificationProgress | null>(null);
    const [exportingHeadlessDiagnostic, setExportingHeadlessDiagnostic] =
        useState(false);
    const [backfillProgress, setBackfillProgress] =
        useState<RecordingSessionBackfillProgress | null>(null);
    const [
        hasBackgroundLocationPermission,
        setHasBackgroundLocationPermission,
    ] = useState(false);

    const [
        checkingBackgroundLocationPermission,
        setCheckingBackgroundLocationPermission,
    ] = useState(true);

    const savingLiveShareRef = useRef(false);
    const [savingLiveShare, setSavingLiveShare] = useState(false);

    const startHomeTutorialAfterLayout = useCallback(() => {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                setTimeout(() => {
                    startTour("home-tutorial");
                }, 150);
            });
        });
    }, [startTour]);

    const refreshAppVersion = useCallback(async (): Promise<void> => {
        if (__DEV__) {
            /*
             * expo run:android等の開発ビルドでは
             * productionのversionCode判定を行わない。
             */
            setAppVersionCheckResult(null);
            return;
        }

        try {
            const result = await checkAppVersion();

            console.log("[AppVersion] Check result:", result);

            setAppVersionCheckResult(result);

            /*
             * 新しいbuildが公開された場合は、
             * 前回カードを閉じていたとしても再表示する。
             */
            if (result.updateAvailable) {
                setUpdateCardDismissed(false);
            }
        } catch (error) {
            /*
             * バージョン確認失敗だけで
             * アプリ本体を使えなくしない。
             */
            console.log("[AppVersion] Check skipped:", error);

            setAppVersionCheckResult(null);
        }
    }, []);

    useEffect(() => {
        const updateAppUsage = async (): Promise<void> => {
            try {
                await updateCurrentUserAppUsage();
            } catch (error) {
                /*
                 * 利用バージョン情報の保存失敗だけで
                 * Home画面を利用不可にしない。
                 */
                console.log("[AppUsage] Initial update skipped:", error);
            }
        };

        void updateAppUsage();
    }, []);

    const handleOpenAppStore = useCallback(async (): Promise<void> => {
        try {
            await openCurrentStore(appVersionCheckResult?.storeUrl);
        } catch (error) {
            console.error("[AppVersion] Open store error:", error);

            Alert.alert(
                Platform.OS === "ios"
                    ? "App Storeを開けません"
                    : "Google Playを開けません",
                "時間をおいて、もう一度お試しください。",
            );
        }
    }, [appVersionCheckResult?.storeUrl]);

    useFocusEffect(
        useCallback(() => {
            void refreshAppVersion();
        }, [refreshAppVersion]),
    );

    useEffect(() => {
        void debugPrintLocationQueueRecoverySummary();
    }, []);

    useEffect(() => {
        const loadSavedHomeSettings = async () => {
            try {
                const raw = await AsyncStorage.getItem(
                    LOCATION_HOME_SETTINGS_STORAGE_KEY,
                );

                if (!raw) {
                    return;
                }

                const savedSettings = JSON.parse(
                    raw,
                ) as SavedLocationHomeSettings;

                if (
                    typeof savedSettings.recordIntervalMs === "number" &&
                    [10000, 30000, 60000, 180000, 300000].includes(
                        savedSettings.recordIntervalMs,
                    )
                ) {
                    setRecordIntervalMs(savedSettings.recordIntervalMs);
                }

                if (savedSettings.version === LOCATION_HOME_SETTINGS_VERSION) {
                    if (
                        typeof savedSettings.recordDistanceMeters ===
                            "number" &&
                        [10, 20, 50, 100].includes(
                            savedSettings.recordDistanceMeters,
                        )
                    ) {
                        setRecordDistanceMeters(
                            savedSettings.recordDistanceMeters,
                        );
                    }
                } else {
                    setRecordDistanceMeters(DEFAULT_RECORD_DISTANCE_METERS);
                }

                // 共有先はCloud側が正本。AsyncStorageの旧選択値は復元しない。
                // 過去の選択値だけで位置共有が開始されることを防ぐ。
            } catch (error) {
                console.error("Load saved home settings error:", error);
            } finally {
                setHasLoadedSavedHomeSettings(true);
            }
        };

        void loadSavedHomeSettings();
    }, []);

    useEffect(() => {
        if (!hasLoadedSavedHomeSettings) {
            return;
        }

        const saveHomeSettings = async () => {
            try {
                const settings: SavedLocationHomeSettings = {
                    version: LOCATION_HOME_SETTINGS_VERSION,
                    recordIntervalMs,
                    recordDistanceMeters,
                };

                await AsyncStorage.setItem(
                    LOCATION_HOME_SETTINGS_STORAGE_KEY,
                    JSON.stringify(settings),
                );
            } catch (error) {
                console.error("Save home settings error:", error);
            }
        };

        void saveHomeSettings();
    }, [hasLoadedSavedHomeSettings, recordIntervalMs, recordDistanceMeters]);

    const liveShareOwnerValues = useMemo(() => {
        return selectedLiveShareUsers
            .map((user) => user.ownerValue)
            .filter((ownerValue): ownerValue is string => !!ownerValue);
    }, [selectedLiveShareUsers]);

    useEffect(() => {
        let cancelled = false;
        const isCurrent = () => !cancelled && !signingOutRef.current;
        setLiveShareUserIconUrls({});
        const loadLiveShareUserIcons = async () => {
            let ownerUserId: string;
            try { ownerUserId = (await getCurrentUser()).userId; }
            catch { return; }
            if (!isCurrent()) return;
            const iconEntries = await Promise.all(liveShareUsers.map(async user => {
                if (!user.iconImagePath || !isCurrent()) return [user.id, null] as const;
                try {
                    const result = await getUrl({ path: user.iconImagePath, options: { expiresIn: 3600 } });
                    return [user.id, result.url.toString()] as const;
                } catch (error) {
                    // A cancelled/account-switched request must not report an
                    // old Identity Pool error as a failure for the new user.
                    if (!isCurrent()) return [user.id, null] as const;
                    let currentUserId: string | undefined;
                    try { currentUserId = (await getCurrentUser()).userId; } catch { return [user.id, null] as const; }
                    if (isCurrent() && currentUserId === ownerUserId) console.error("Load live share user icon error:", { userId: user.userId, error });
                    return [user.id, null] as const;
                }
            }));
            if (!isCurrent()) return;
            try {
                if ((await getCurrentUser()).userId !== ownerUserId || !isCurrent()) return;
                setLiveShareUserIconUrls(Object.fromEntries(iconEntries));
            } catch { /* Signed out while loading; discard the old result. */ }
        };
        const pending = loadLiveShareUserIcons();
        pendingShareIconsRef.current.add(pending);
        void pending.finally(() => pendingShareIconsRef.current.delete(pending));
        return () => { cancelled = true; };
    }, [liveShareUsers]);

    const {
        isRecording,
        recordingStartedAt,
        activeRecordingSessionId,
        continuationPrompt,
        autoStoppedSessionId,

        planLimitAutoStop,

        startRecording,
        stopRecording,
        confirmContinuation,
        clearAutoStoppedSession,
        clearPlanLimitAutoStop,
    } = useForegroundLocationRecorder({
        intervalMs: recordIntervalMs,
        distanceMeters: recordDistanceMeters,
        liveShareOwnerValues,

        // 現在のコードで既に指定している場合はそのまま維持
        subscriptionTier,
    });

    const recordingBlinkAnim = useRef(new Animated.Value(1)).current;
    const [elapsedSeconds, setElapsedSeconds] = useState(0);
    const [startingRecording, setStartingRecording] = useState(false);
    const [stoppingRecording, setStoppingRecording] = useState(false);
    const recordingControlsLocked = isRecording || startingRecording;
    const [checkingBackgroundHeartbeat, setCheckingBackgroundHeartbeat] =
        useState(false);

    const [backgroundHeartbeatStatus, setBackgroundHeartbeatStatus] =
        useState<BackgroundLocationHeartbeatStatus | null>(null);
    const [backgroundStageDiagnostic, setBackgroundStageDiagnostic] =
        useState<BackgroundTaskStageDiagnostic | null>(null);
    const [backgroundHeartbeatCheckedAt, setBackgroundHeartbeatCheckedAt] =
        useState<number | null>(null);
    const [hasStaleLiveSharingState, setHasStaleLiveSharingState] =
        useState(false);

    const [clearingStaleLiveSharing, setClearingStaleLiveSharing] =
        useState(false);
    const continuationAlertKeyRef = useRef<string | null>(null);
    const handledAutoStoppedSessionIdRef = useRef<string | null>(null);
    const handledPlanLimitAutoStopKeyRef = useRef<string | null>(null);
    /*
     * Foreground高速queue回収の多重実行を防止する。
     */
    const foregroundQueueDrainRunningRef = useRef(false);

    /*
     * background / inactive → active の遷移を判定する。
     */
    const appStateRef = useRef(AppState.currentState);
    const [sessionNameModalVisible, setSessionNameModalVisible] =
        useState(false);
    const [sessionNameInput, setSessionNameInput] = useState("");
    const [pendingSessionId, setPendingSessionId] = useState<string | null>(
        null,
    );
    const [pendingSessionShareOwnerValues, setPendingSessionShareOwnerValues] =
        useState<string[]>([]);
    const [pendingRecordingIntervalMs, setPendingRecordingIntervalMs] =
        useState<number | null>(null);
    const [pendingRecordingDistanceMeters, setPendingRecordingDistanceMeters] =
        useState<number | null>(null);
    const [savingSessionName, setSavingSessionName] = useState(false);
    const [saveRequested, setSaveRequested] = useState(false);
    const [pendingLifecycleStop, setPendingLifecycleStop] = useState<RecordingLifecycleReceipt | null>(null);
    const [retryingLifecycleStop, setRetryingLifecycleStop] = useState(false);

    const sessionNameMutationRef = useRef(false);
    const sessionNameDeferredRef = useRef(false);
    const [discardRequested, setDiscardRequested] = useState(false);
    const [pendingDiscardSessionId, setPendingDiscardSessionId] = useState<string | null>(null);
    useEffect(() => {
        let cancelled=false;
        setSaveRequested(false);
        if(pendingSessionId) void getCurrentUser().then(user=>recordingLifecycle.read(user.userId,pendingSessionId))
            .then(receipt=>{if(!cancelled) setSaveRequested(receipt?.state==="SAVE_REQUESTED" || receipt?.state==="SAVED");})
            .catch(error=>{if(!cancelled) setSaveRequested(true);console.error("Read save state failed; discard disabled:",error);});
        return ()=>{cancelled=true;};
    },[pendingSessionId]);

    useEffect(() => {
        let cancelled = false;
        setDiscardRequested(false);
        if (pendingSessionId) {
            void getCurrentUser().then(user => isLocationQueueSessionDiscarded(user.userId, pendingSessionId))
                .then(value => { if (!cancelled) setDiscardRequested(value); })
                .catch(error => console.error("Discard intent load failed:", error));
        }
        return () => { cancelled = true; };
    }, [pendingSessionId]);
    useFocusEffect(useCallback(() => {
        let cancelled = false;
        if (!isRecording && !pendingSessionId) {
            void (async () => {
                const user = await getCurrentUser();
                const pending = await listPendingLocationQueueDiscards(user.userId);
                const currentUserId = (await getCurrentUser()).userId;
                if (cancelled || signingOutRef.current || currentUserId !== user.userId) return;
                setPendingDiscardSessionId(pending[0]?.recordingSessionId ?? null);
            })().catch(error => console.error("Pending discard recovery failed:", error));
        }
        return () => { cancelled = true; };
    }, [isRecording, pendingSessionId]));
    const [currentMonthActivityCount, setCurrentMonthActivityCount] = useState<
        number | null
    >(null);

    /*
     * アプリ情報画面の「使い方を見る」からHomeへ戻ってきた場合、
     * Home画面の描画完了後にチュートリアルを開始する。
     *
     * 自動記録中・開始処理中・停止処理中は、
     * Guidewayの対象要素が通常時と異なるため開始しない。
     *
     * また、
     * ・保存済みHome設定
     * ・Background Location権限
     *
     * の確認が完了してからGuidewayを開始する。
     * これらの確認途中で開始すると、
     * 後から画面レイアウトが変化してハイライト位置がずれることがある。
     */
    useEffect(() => {
        if (!route.params?.startTutorial) {
            return;
        }

        if (isRecording || startingRecording || stoppingRecording) {
            navigation.setParams({
                startTutorial: false,
            });

            Alert.alert(
                "使い方を表示できません",
                "自動記録中は使い方を表示できません。自動記録を停止してからもう一度お試しください。",
            );

            return;
        }

        /*
         * AsyncStorageからHome設定を読み込んでいる途中は
         * UIがまだ確定していないため開始しない。
         */
        if (!hasLoadedSavedHomeSettings) {
            return;
        }

        /*
         * Background Location権限の確認中は、
         * 確認完了後に警告ボックスが表示／非表示になる可能性がある。
         *
         * Guideway開始後にレイアウトが変わると
         * ターゲット座標がずれるため、確認完了まで待つ。
         */
        if (checkingBackgroundLocationPermission) {
            return;
        }

        const timerId = setTimeout(() => {
            /*
             * 先にパラメータを解除しておくことで、
             * 再レンダーや画面再フォーカスによる二重起動を防ぐ。
             */
            navigation.setParams({
                startTutorial: false,
            });

            /*
             * requestAnimationFrameを使って
             * レイアウト確定後にGuidewayを開始する。
             */
            startHomeTutorialAfterLayout();
        }, 500);

        return () => {
            clearTimeout(timerId);
        };
    }, [
        route.params?.startTutorial,
        isRecording,
        startingRecording,
        stoppingRecording,
        hasLoadedSavedHomeSettings,
        checkingBackgroundLocationPermission,
        navigation,
        startHomeTutorialAfterLayout,
    ]);

    const loadLoginUserName = useCallback(async () => {
        try {
            const profile = await getCurrentUserProfile();

            const name =
                profile?.displayName?.trim() ||
                profile?.email?.trim() ||
                "ユーザー";

            setLoginUserName(name);

            const nextIsAdmin = profile?.role === "admin";

            console.log("[AdminCheck] isAdmin:", {
                role: profile?.role,
                isAdmin: nextIsAdmin,
            });

            // 追加
            setIsAdmin(nextIsAdmin);

            if (profile?.iconImagePath) {
                const urlResult = await getUrl({
                    path: profile.iconImagePath,
                    options: {
                        expiresIn: 3600,
                    },
                });

                setLoginUserIconUrl(urlResult.url.toString());
            } else {
                setLoginUserIconUrl(null);
            }
        } catch (error) {
            console.error("Load login user name error:", error);

            setLoginUserName("ユーザー");
            setLoginUserIconUrl(null);

            // 追加
            setIsAdmin(false);
        }
    }, []);

    const loadLiveShareUsers = useCallback(async () => {
        if (signingOutRef.current) return;
        try {
            const ownerUserId = (await getCurrentUser()).userId;
            if (signingOutRef.current) return;
            setLoadingLiveShareUsers(true);

            /*
             * UserProfile全件ではなく、
             * 自分と同じShareGroupに所属するユーザーだけを取得する。
             */
            const result = (await (client.queries.listMyShareCandidates as any)(
                {},
            )) as ShareCandidateQueryResult;

            if (signingOutRef.current || (await getCurrentUser()).userId !== ownerUserId) return;
            if (result.errors?.length) {
                console.error("listMyShareCandidates errors:", result.errors);

                /*
                 * 共有候補一覧の取得に失敗しても、
                 * 現在の共有状態やModal内の選択状態は変更しない。
                 */
                setLiveShareUsers([]);

                Alert.alert(
                    "取得エラー",
                    "共有可能なグループメンバーを取得できませんでした。",
                );

                return;
            }

            const users: UserProfileItem[] = (result.data ?? [])
                .filter(
                    (user): user is ShareCandidateItem =>
                        user !== null &&
                        typeof user.userId === "string" &&
                        typeof user.ownerValue === "string" &&
                        user.ownerValue.length > 0,
                )
                .map(
                    (user: ShareCandidateItem): UserProfileItem => ({
                        id: user.userId,
                        userId: user.userId,
                        email: user.email ?? null,
                        displayName: user.displayName ?? null,
                        ownerValue: user.ownerValue,
                        searchText: null,
                        iconImagePath: user.iconImagePath ?? null,
                    }),
                )
                .sort((a, b) => {
                    const aName = a.displayName || a.email || "";

                    const bName = b.displayName || b.email || "";

                    return aName.localeCompare(bName, "ja");
                });

            setLiveShareUsers(users);

            // Cloudで確定した共有先だけを有効な選択として反映する。
            // グループ候補との照合はuserIdではなくownerValueで行う。
            const sharingState = await getLiveLocationSharingState();
            if (signingOutRef.current || (await getCurrentUser()).userId !== ownerUserId) return;
            const cloudOwners =
                sharingState.enabled && sharingState.revision >= 1
                    ? new Set(sharingState.sharedOwners)
                    : new Set<string>();
            const verifiedUsers = users.filter(
                (user) => !!user.ownerValue && cloudOwners.has(user.ownerValue),
            );

            if (cloudOwners.size !== verifiedUsers.length) {
                console.warn(
                    "[LiveLocation] Cloud share owners not in candidates",
                    {
                        cloudOwnerCount: cloudOwners.size,
                        matchedCount: verifiedUsers.length,
                    },
                );
            }

            // 保存処理と並走した古い取得結果でUIを上書きしない。
            if (!savingLiveShareRef.current) {
                setSelectedLiveShareUsers(verifiedUsers);
                setDraftLiveShareUsers(verifiedUsers);
            }
        } catch (error) {
            if (signingOutRef.current) return;
            console.error("Load live share users error:", error);

            /*
             * 知らない／過去のユーザーへ
             * 誤って共有し続けないため、
             * エラー時はfail closedとする。
             */
            setLiveShareUsers([]);

            Alert.alert(
                "取得エラー",
                "共有可能なグループメンバーの取得に失敗しました。",
            );
        } finally {
            setLoadingLiveShareUsers(false);
        }
    }, []);

    useEffect(() => Hub.listen("auth", ({ payload }) => {
        if (payload.event === "signedOut") {
            signingOutRef.current = true;
            setLiveShareUserIconUrls({});
            setLiveShareUsers([]);
            setSelectedLiveShareUsers([]);
            setDraftLiveShareUsers([]);
        } else if (payload.event === "signedIn") {
            signingOutRef.current = false;
            void loadLiveShareUsers();
        }
    }), [loadLiveShareUsers]);

    const filteredLiveShareUsers = useMemo(() => {
        const keyword = liveShareSearchText.trim().toLowerCase();

        if (!keyword) {
            return liveShareUsers;
        }

        return liveShareUsers.filter((user) => {
            return (
                (user.displayName ?? "").toLowerCase().includes(keyword) ||
                (user.email ?? "").toLowerCase().includes(keyword)
            );
        });
    }, [liveShareUsers, liveShareSearchText]);

    const handleSaveLiveShareUsers = async (): Promise<void> => {
        if (savingLiveShareRef.current) {
            return;
        }

        if (recordingControlsLocked) {
            return;
        }

        savingLiveShareRef.current = true;
        setSavingLiveShare(true);

        try {
            const nextOwners = Array.from(
                new Set(
                    draftLiveShareUsers
                        .map((user) => user.ownerValue)
                        .filter(
                            (value): value is string =>
                                typeof value === "string" && value.length > 0,
                        ),
                ),
            );

            /*
             * 今回は共有世代の保存処理を実装する段階。
             * 共有完全停止の操作は既存の専用処理を使用する。
             */
            if (nextOwners.length === 0) {
                Alert.alert(
                    "現在地共有",
                    "共有をすべて解除する場合は、共有先の解除操作を使用してください。",
                );
                return;
            }

            // サーバーに確定している状態を取得
            const currentSharing = await getLiveLocationSharingState();

            const sameOwners =
                currentSharing.sharedOwners.length === nextOwners.length &&
                nextOwners.every((owner) =>
                    currentSharing.sharedOwners.includes(owner),
                );

            let nextRevision = currentSharing.revision;

            /*
             * 共有先が変わった場合だけMutation実行。
             * 同じ共有先で保存した場合はrevisionを増やさない。
             */
            if (!currentSharing.enabled || !sameOwners) {
                nextRevision = await changeLiveLocationSharing(
                    nextOwners,
                    currentSharing.revision,
                );
            }

            console.log("[LiveLocation] Cloud sharing saved:", {
                nextRevision,
                ownerCount: nextOwners.length,
            });

            // サーバーで確定した世代をローカルへ保存
            const backgroundStatus = await getBackgroundRecordingStatus();

            const backgroundUserId = backgroundStatus.state?.userId;

            const currentUser = await getCurrentUser();

            if (backgroundUserId && backgroundUserId !== currentUser.userId) {
                throw new Error("LIVE_LOCATION_BACKGROUND_USER_MISMATCH");
            }

            if (backgroundUserId) {
                await saveBackgroundShareRevision(
                    currentUser.userId,
                    nextRevision,
                    nextOwners,
                );
            }

            // Cloud更新とローカル保存後にUIを確定
            setSelectedLiveShareUsers(draftLiveShareUsers);
            setLiveShareStatusMessage("");
            setLiveShareModalVisible(false);
        } catch (error) {
            console.error(
                "[LiveLocation] Save sharing settings failed:",
                error,
            );

            Alert.alert(
                "現在地共有の設定エラー",
                "共有設定を保存できませんでした。共有状態を確認してから、もう一度お試しください。",
            );
        } finally {
            savingLiveShareRef.current = false;
            setSavingLiveShare(false);
        }
    };

    const openLiveShareModal = () => {
        if (recordingControlsLocked) {
            return;
        }

        setDraftLiveShareUsers(selectedLiveShareUsers);
        setLiveShareSearchText("");
        setLiveShareModalVisible(true);
        void loadLiveShareUsers();
    };

    const clearLiveShareUsers = async (): Promise<void> => {
        if (recordingControlsLocked) {
            return;
        }

        try {
            /*
             * 自動記録停止後も現在地共有が継続している場合、
             * UI上の共有先を空にするだけでは、
             * background側のliveShareOwnerValuesと
             * Background Location taskが残ってしまう。
             *
             * 「共有先をすべて解除」した場合は、
             * Background Locationも完全停止する。
             */
            await stopBackgroundLocationRecording({
                continueLiveSharing: false,
            });

            /*
             * Background側の停止に成功してから
             * UI側の共有状態も解除する。
             */
            setSelectedLiveShareUsers([]);
            setDraftLiveShareUsers([]);
            setLiveShareStatusMessage("");
        } catch (error) {
            console.error("Clear live sharing error:", error);

            Alert.alert(
                "現在地共有の停止エラー",
                "現在地共有を停止できませんでした。もう一度お試しください。",
            );
        }
    };

    const refreshStaleLiveSharingState =
        useCallback(async (): Promise<void> => {
            try {
                const backgroundStatus = await getBackgroundRecordingStatus();

                const backgroundState = backgroundStatus.state;

                const hasStaleSharing =
                    backgroundState?.isRecording !== true &&
                    (backgroundState?.liveShareOwnerValues?.length ?? 0) > 0 &&
                    selectedLiveShareUsers.length === 0;

                setHasStaleLiveSharingState(hasStaleSharing);
            } catch (error) {
                console.error("Check stale live sharing state error:", error);

                /*
                 * 確認に失敗した場合は、
                 * 誤って停止操作を出さない。
                 */
                setHasStaleLiveSharingState(false);
            }
        }, [selectedLiveShareUsers]);

    const handleClearStaleLiveSharing = useCallback(async (): Promise<void> => {
        if (clearingStaleLiveSharing) {
            return;
        }

        try {
            setClearingStaleLiveSharing(true);

            /*
             * ボタン表示後に状態が変化している可能性があるため、
             * 停止直前にBackground stateを再確認する。
             */
            const backgroundStatus = await getBackgroundRecordingStatus();

            const backgroundState = backgroundStatus.state;

            const hasStaleSharing =
                backgroundState?.isRecording !== true &&
                (backgroundState?.liveShareOwnerValues?.length ?? 0) > 0 &&
                selectedLiveShareUsers.length === 0;

            if (!hasStaleSharing) {
                setHasStaleLiveSharingState(false);

                Alert.alert(
                    "現在地共有",
                    "残留している現在地共有状態はありません。",
                );
                return;
            }

            Alert.alert(
                "残留している現在地共有を停止しますか？",
                "画面上では共有していませんが、Background側に現在地共有状態が残っています。\n\n停止するとBackground Location taskも停止します。",
                [
                    {
                        text: "キャンセル",
                        style: "cancel",
                    },
                    {
                        text: "停止する",
                        style: "destructive",
                        onPress: () => {
                            void (async () => {
                                try {
                                    /*
                                     * ユーザーが明示的に停止を選択した場合だけ
                                     * Background taskを停止する。
                                     */
                                    await stopBackgroundLocationRecording({
                                        continueLiveSharing: false,
                                    });

                                    setSelectedLiveShareUsers([]);
                                    setDraftLiveShareUsers([]);
                                    setLiveShareStatusMessage("");
                                    setHasStaleLiveSharingState(false);

                                    Alert.alert(
                                        "現在地共有",
                                        "残留していた現在地共有を停止しました。",
                                    );
                                } catch (error) {
                                    console.error(
                                        "Clear stale live sharing error:",
                                        error,
                                    );

                                    Alert.alert(
                                        "停止エラー",
                                        "残留している現在地共有を停止できませんでした。",
                                    );
                                } finally {
                                    setClearingStaleLiveSharing(false);
                                }
                            })();
                        },
                    },
                ],
                {
                    cancelable: true,
                    onDismiss: () => {
                        setClearingStaleLiveSharing(false);
                    },
                },
            );
        } catch (error) {
            console.error(
                "Check stale live sharing before clear error:",
                error,
            );

            Alert.alert(
                "確認エラー",
                "現在地共有の状態を確認できませんでした。",
            );

            setClearingStaleLiveSharing(false);
        }
    }, [clearingStaleLiveSharing, selectedLiveShareUsers]);

    const toggleLiveShareUser = (user: UserProfileItem) => {
        setDraftLiveShareUsers((currentUsers) => {
            const exists = currentUsers.some(
                (currentUser) => currentUser.id === user.id,
            );

            if (exists) {
                return currentUsers.filter(
                    (currentUser) => currentUser.id !== user.id,
                );
            }

            return [...currentUsers, user];
        });
    };

    const liveShareUserName =
        selectedLiveShareUsers.length === 0
            ? ""
            : selectedLiveShareUsers
                  .map((user) => user.displayName || user.email || "名前未設定")
                  .join("、");

    const refreshBackgroundLocationPermission =
        useCallback(async (): Promise<void> => {
            try {
                setCheckingBackgroundLocationPermission(true);

                const permission =
                    await Location.getBackgroundPermissionsAsync();

                setHasBackgroundLocationPermission(
                    permission.status === Location.PermissionStatus.GRANTED,
                );
            } catch (error) {
                console.error(
                    "Check background location permission error:",
                    error,
                );

                setHasBackgroundLocationPermission(false);
            } finally {
                setCheckingBackgroundLocationPermission(false);
            }
        }, []);

    const loadCurrentMonthSubscriptionUsage = useCallback(async (): Promise<{
        monthKey: string;
        activityCount: number;
    }> => {
        const currentMonthKey = createMonthKey(new Date());

        const profile = await getCurrentUserProfile();
        console.log("[AdminCheck] UserProfile:", {
            id: profile?.id,
            userId: profile?.userId,
            email: profile?.email,
            role: profile?.role,
        });
        /*
         * UserProfileに保存されている課金用月キーが
         * 現在の月と一致している場合は、
         * 保存済みの件数をそのまま使用する。
         */
        if (profile.subscriptionUsageMonthKey === currentMonthKey) {
            const activityCount =
                profile.currentMonthRecordedActivityCount ?? 0;

            console.log(
                "[SubscriptionUsage] Current month usage loaded from UserProfile:",
                {
                    currentMonthKey,
                    activityCount,
                },
            );

            return {
                monthKey: currentMonthKey,
                activityCount,
            };
        }

        /*
         * 月が変わっている、またはまだ課金用月キーが
         * 作成されていない場合はRecordingSessionを正本として
         * 当月件数を再計算する。
         */
        console.log(
            "[SubscriptionUsage] Month key changed. Recalculating usage:",
            {
                savedMonthKey: profile.subscriptionUsageMonthKey ?? null,
                currentMonthKey,
            },
        );

        const activityCount = await recalculateCurrentUserSubscriptionUsage();

        return {
            monthKey: currentMonthKey,
            activityCount,
        };
    }, []);

    const deferSessionName = () => {
        if (!pendingSessionId || savingSessionName || sessionNameMutationRef.current) return;

        sessionNameDeferredRef.current = true;
        Keyboard.dismiss();
        setSessionNameModalVisible(false);
    };

    const resumeSessionName = () => {
        if (!pendingSessionId || isRecording || sessionNameMutationRef.current) return;

        sessionNameDeferredRef.current = false;
        setSessionNameModalVisible(true);
    };

    const handleSessionNameRequestClose = () => {
        if (Keyboard.isVisible()) {
            Keyboard.dismiss();
            return;
        }
        deferSessionName();
    };

    const handleStartRecording = async () => {
        if (startingRecording) {
            return;
        }
        if (sessionNameDeferredRef.current) {
            resumeSessionName();
            return;
        }

        try {
            setStartingRecording(true);
            setLiveShareStatusMessage("");
            setPlanLimitStatusMessage("");

            const intervalAllowed = isRecordingIntervalAllowed(
                subscriptionTier,
                recordIntervalMs,
            );

            const distanceAllowed = isRecordingDistanceAllowed(
                subscriptionTier,
                recordDistanceMeters,
            );

            if (!intervalAllowed || !distanceAllowed) {
                Alert.alert(
                    "記録設定を確認してください",
                    "現在のプランでは利用できない記録設定が選択されています。\n\n無料プランでは記録頻度30秒以上、移動距離50m以上を選択してください。",
                );

                return;
            }
            /*
             * Phase 2:
             * 月間アクティビティ数の制限を確認する。
             *
             * Premiumなど月間上限のないプランの場合は
             * このチェック自体をスキップする。
             */
            const planLimits = getSubscriptionPlanLimits(subscriptionTier);

            if (planLimits.maxMonthlyActivities !== null) {
                const usage = await loadCurrentMonthSubscriptionUsage();
                setCurrentMonthActivityCount(usage.activityCount);

                const planLimits = getSubscriptionPlanLimits(subscriptionTier);

                const canStart = canStartMonthlyActivity(
                    subscriptionTier,
                    usage.activityCount,
                );

                console.log("[SubscriptionUsage] Recording start check:", {
                    subscriptionTier,
                    monthKey: usage.monthKey,
                    activityCount: usage.activityCount,
                    maxMonthlyActivities: planLimits.maxMonthlyActivities,
                    canStart,
                });

                if (!canStart) {
                    Alert.alert(
                        "今月の記録上限に達しました",
                        `無料プランでは1か月に${planLimits.maxMonthlyActivities}件までアクティビティを記録できます。\n\nPremiumプランでは月間アクティビティ数の制限なく記録できます。`,
                    );

                    return;
                }
            }
            await startRecording();
        } catch (error) {
            if (isBackgroundLocationDisclosureDeclined(error)) {
                /*
                 * 事前説明で「キャンセル」を選択した場合。
                 * ユーザーによる通常操作なのでエラー表示はしない。
                 */
                return;
            }

            if (isForegroundLocationPermissionError(error)) {
                return;
            }

            if (isBackgroundLocationPermissionError(error)) {
                /*
                 * backgroundLocationService側で、
                 * 「常に許可」や設定画面への案内を表示済み。
                 */
                return;
            }

            console.error("Start recording error:", error);

            Alert.alert(
                "自動記録開始エラー",
                "自動記録を開始できませんでした。",
            );
        } finally {
            setStartingRecording(false);
        }
    };

    const handleOpenBackgroundLocationSettings = useCallback(async () => {
        try {
            /*
             * まずExpo Locationから
             * バックグラウンド位置情報権限を要求する。
             *
             * AndroidではOSバージョンによって
             * システム設定画面へ誘導される。
             */
            const permission =
                await Location.requestBackgroundPermissionsAsync();

            if (permission.status === "granted") {
                setHasBackgroundLocationPermission(true);

                Alert.alert(
                    "位置情報の設定",
                    "位置情報の「常に許可」が有効になりました。",
                );

                return;
            }

            /*
             * Expo側の権限要求だけでは設定できなかった場合は、
             * このアプリのOS設定画面を開く。
             */
            await Linking.openSettings();
        } catch (error) {
            console.error("Open background location settings error:", error);

            try {
                await Linking.openSettings();
            } catch (settingsError) {
                console.error("Open app settings error:", settingsError);

                Alert.alert(
                    "設定画面を開けませんでした",
                    "端末の設定からAcLog Fitの位置情報権限を「常に許可」に変更してください。",
                );
            }
        }
    }, []);

    const handleCheckBackgroundHeartbeat =
        useCallback(async (): Promise<void> => {
            if (checkingBackgroundHeartbeat) {
                return;
            }

            try {
                setCheckingBackgroundHeartbeat(true);

                const status = await getBackgroundLocationTaskHeartbeatStatus();

                setBackgroundHeartbeatStatus(status);
                setBackgroundHeartbeatCheckedAt(Date.now());

                try {
                    const backgroundStatus =
                        await getBackgroundRecordingStatus();
                    const cloudState = await getLiveLocationSharingState();

                    const backgroundRevision =
                        backgroundStatus.state?.shareRevision ?? null;

                    const backgroundOwnerCount =
                        backgroundStatus.state?.liveShareOwnerValues?.length ??
                        0;

                    console.log("[LiveLocation] Revision diagnostic:", {
                        backgroundRevision,
                        backgroundOwnerCount,
                        cloudRevision: cloudState.revision,
                        cloudEnabled: cloudState.enabled,
                        cloudOwnerCount: cloudState.sharedOwners.length,

                        revisionMatches:
                            backgroundRevision === cloudState.revision,

                        ownerCountMatches:
                            backgroundOwnerCount ===
                            cloudState.sharedOwners.length,
                    });
                } catch (error) {
                    console.error(
                        "[LiveLocation] Revision diagnostic failed:",
                        error,
                    );
                }
                /*
                 * 追加：端末内のstage診断を取得
                 */
                try {
                    const diagnostic = await getBackgroundTaskStageDiagnostic();

                    setBackgroundStageDiagnostic(diagnostic);

                    console.log(
                        "[BG_STAGE_DIAGNOSTIC]",
                        JSON.stringify(diagnostic),
                    );
                } catch (stageError) {
                    console.error("[BG_STAGE_DIAGNOSTIC_FAILED]", stageError);

                    setBackgroundStageDiagnostic(null);
                }
            } catch (error) {
                console.error(
                    "Check background location heartbeat error:",
                    error,
                );

                Alert.alert(
                    "確認エラー",
                    "バックグラウンドタスクの実行状況を確認できませんでした。",
                );
            } finally {
                setCheckingBackgroundHeartbeat(false);
            }
        }, [checkingBackgroundHeartbeat]);

    const drainCurrentLocationQueueInForeground =
        useCallback(async (): Promise<void> => {
            /*
             * 同じForeground期間中に多重起動しない。
             */
            if (foregroundQueueDrainRunningRef.current) {
                return;
            }

            foregroundQueueDrainRunningRef.current = true;

            try {
                /*
                 * UI側のstateではなく、
                 * background taskと共有している保存済みstateを参照する。
                 *
                 * userId / sessionId / interval / distanceの不一致を防ぐ。
                 */
                const backgroundStatus = await getBackgroundRecordingStatus();

                const backgroundState = backgroundStatus.state;

                if (
                    !backgroundState?.isRecording ||
                    !backgroundState.recordingSessionId ||
                    !backgroundState.userId
                ) {
                    return;
                }

                const { drainLocationQueueRepeatedly } =
                    await import("../services/locationQueueUploadService");

                /*
                 * Foregroundではbackground callbackとは異なり、
                 * SQLite pendingを連続して回収する。
                 *
                 * drainLocationQueueSafely() 1回あたりの最大2件という
                 * background側の安全制限はそのまま利用し、
                 * それを短い間隔で繰り返す。
                 *
                 * 1 pass:
                 *   最大50 iteration × 2件 = 最大100件程度
                 *
                 * 最大3 passまで実行するため、
                 * 1回のForeground復帰で最大約300件を回収できる。
                 */
                const MAX_FOREGROUND_DRAIN_PASSES = 3;

                for (
                    let passIndex = 0;
                    passIndex < MAX_FOREGROUND_DRAIN_PASSES;
                    passIndex += 1
                ) {
                    /*
                     * drain中に再びbackgroundへ移った場合は、
                     * その時点で高速回収を終了する。
                     */
                    if (AppState.currentState !== "active") {
                        break;
                    }

                    const result = await drainLocationQueueRepeatedly({
                        userId: backgroundState.userId,
                        recordingSessionId: backgroundState.recordingSessionId,
                        intervalMs: backgroundState.intervalMs,
                        distanceMeters: backgroundState.distanceMeters,

                        fallbackSharedOwners:
                            backgroundState.liveShareOwnerValues ?? [],

                        /*
                         * Foreground復帰時は直近60秒分も対象にする。
                         *
                         * direct保存済みの場合は決定的IDによって
                         * duplicateとして安全に処理される。
                         *
                         * direct保存に失敗してSQLiteだけに残った
                         * 最新地点も回収対象にできる。
                         */
                        forceIncludeRecent: true,

                        /*
                         * foregroundでは1回に最大10行処理する。
                         * background callbackは未指定なので従来通り2行。
                         */
                        maxItems: 10,
                        maxIterations: 50,
                    });

                    console.log("Foreground SQLite queue drain completed:", {
                        passIndex: passIndex + 1,
                        recordingSessionId: backgroundState.recordingSessionId,
                        ...result,
                    });

                    /*
                     * empty/completedなら回収終了。
                     */
                    if (
                        result.stopReason === "empty" ||
                        result.stopReason === "completed"
                    ) {
                        break;
                    }

                    /*
                     * 通信エラー・timeout・別drain実行中の場合は、
                     * このForeground復帰では無理に続行しない。
                     */
                    if (
                        result.stopReason === "alreadyRunning" ||
                        result.stopReason === "createFailed" ||
                        result.stopReason === "createTimedOut" ||
                        result.stopReason === "timeBudgetExceeded"
                    ) {
                        break;
                    }

                    /*
                     * maxIterationsReached かつpendingが残っている場合だけ
                     * 次passへ進む。
                     */
                    if (
                        result.stopReason !== "maxIterationsReached" ||
                        !result.remainingPendingCount ||
                        result.remainingPendingCount <= 0
                    ) {
                        break;
                    }
                }
            } catch (error) {
                /*
                 * Foreground queue回収失敗で
                 * Home画面や自動記録を失敗させない。
                 */
                console.error(
                    "Foreground SQLite location queue drain error:",
                    error,
                );
            } finally {
                foregroundQueueDrainRunningRef.current = false;
            }
        }, []);

    useEffect(() => {
        const subscription = AppState.addEventListener(
            "change",
            (nextAppState) => {
                const previousAppState = appStateRef.current;

                appStateRef.current = nextAppState;

                /*
                 * background / inactive
                 *          ↓
                 *        active
                 *
                 * になった時だけSQLite pendingを高速回収する。
                 */
                if (
                    previousAppState !== "active" &&
                    nextAppState === "active"
                ) {
                    /*
                     * アプリがForegroundへ復帰した日時と
                     * 現在インストールされているVersion/Buildを保存する。
                     */
                    void updateCurrentUserAppUsage().catch((error) => {
                        console.log(
                            "[AppUsage] Foreground update skipped:",
                            error,
                        );
                    });
                    /*
                     * 設定画面から戻った場合も、
                     * 「常に許可」状態を再確認する。
                     */
                    void refreshBackgroundLocationPermission();

                    void drainCurrentLocationQueueInForeground();
                }
            },
        );

        return () => {
            subscription.remove();
        };
    }, [
        drainCurrentLocationQueueInForeground,
        refreshBackgroundLocationPermission,
    ]);

    useEffect(() => {
        void refreshBackgroundLocationPermission();
    }, [refreshBackgroundLocationPermission]);

    const loadCurrentMonthActivityUsage = useCallback(async () => {
        try {
            const profile = await getCurrentUserProfile();

            setCurrentMonthActivityCount(
                profile.currentMonthRecordedActivityCount ?? 0,
            );
        } catch (error) {
            console.error(
                "[SubscriptionUsage] load current month activity count error:",
                error,
            );

            setCurrentMonthActivityCount(null);
        }
    }, []);

    useFocusEffect(
        useCallback(() => {
            void loadLoginUserName();
            void loadLiveShareUsers();
            void loadCurrentMonthActivityUsage();
        }, [
            loadLoginUserName,
            loadLiveShareUsers,
            loadCurrentMonthActivityUsage,
        ]),
    );

    useEffect(() => {
        void refreshStaleLiveSharingState();
    }, [refreshStaleLiveSharingState]);

    useEffect(() => {
        if (!isRecording) {
            recordingBlinkAnim.stopAnimation();
            recordingBlinkAnim.setValue(1);
            return;
        }

        // 点滅アニメーションの開始
        const animation = Animated.loop(
            Animated.sequence([
                Animated.timing(recordingBlinkAnim, {
                    toValue: 0.2,
                    duration: 500,
                    useNativeDriver: true,
                }),
                Animated.timing(recordingBlinkAnim, {
                    toValue: 1,
                    duration: 500,
                    useNativeDriver: true,
                }),
            ]),
        );

        animation.start();

        return () => {
            animation.stop();
        };
    }, [isRecording, recordingBlinkAnim]);

    useEffect(() => {
        if (!isRecording || !recordingStartedAt) {
            if (!stoppingRecording) {
                setElapsedSeconds(0);
            }

            return;
        }

        // 停止ボタン押下後は、保存処理中でもカウントアップしない
        if (stoppingRecording) {
            return;
        }

        const updateElapsedSeconds = () => {
            const startedAtTime = new Date(recordingStartedAt).getTime();
            const seconds = Math.floor((Date.now() - startedAtTime) / 1000);
            setElapsedSeconds(seconds);
        };

        updateElapsedSeconds();

        const timerId = setInterval(updateElapsedSeconds, 1000);

        return () => {
            clearInterval(timerId);
        };
    }, [isRecording, recordingStartedAt, stoppingRecording]);

    //
    const handleSignOut = async () => {
        if (isRecording) {
            Alert.alert(
                "自動記録中です",
                "サインアウトする前に自動記録を停止してください。",
            );
            return;
        }

        if (selectedLiveShareUsers.length > 0) {
            Alert.alert(
                "現在地を共有中です",
                "サインアウトする前に「共有先をすべて解除」してください。",
            );
            return;
        }

        if (signingOutRef.current) return;
        signingOutRef.current = true;
        setLiveShareUserIconUrls({});
        try {
            // Let old getUrl credential lookups settle before Amplify clears
            // the old Identity Pool cache. Do not start new icon requests.
            await Promise.allSettled([...pendingShareIconsRef.current]);
            await signOut();
        } catch (error) {
            signingOutRef.current = false;
            void loadLiveShareUsers();
            console.error("Sign out error:", error);
            Alert.alert("サインアウトエラー", "サインアウトできませんでした。");
        }
    };

    const listLocationLogsBySessionId = useCallback(
        async (recordingSessionId: string) => {
            const allData: any[] = [];
            let nextToken: string | null = null;

            const locationLogModel = client.models.LocationLog as any;

            do {
                // Query only this session; keep all pages and fail on API errors.
                const result =
                    (await locationLogModel.listLocationLogsBySessionAndRecordedAt({
                        recordingSessionId,
                        sortDirection: "ASC",
                        limit: 1000,
                        nextToken: nextToken ?? undefined,
                    })) as LocationLogListResult;

                if (result.errors) {
                    console.error(
                        "LocationLog session list errors:",
                        result.errors,
                    );
                    throw new Error("LocationLog session list failed");
                }

                allData.push(...(result.data ?? []));
                nextToken = result.nextToken ?? null;
            } while (nextToken);

            return allData;
        },
        [],
    );

    // セッションIDを生成する関数
    const saveSessionName = async (name: string) => {
        if (!pendingSessionId || sessionNameMutationRef.current) {
            return;
        }

        const trimmedName = name.trim();
        const sessionName =
            trimmedName ||
            `自動記録 ${formatDateTime(new Date().toISOString())}`;

        try {
            sessionNameMutationRef.current = true;
            setSavingSessionName(true);

            // 保存対象のセッションIDと認証ユーザーを確定する。
            const targetSessionId = pendingSessionId;
            const currentUser = await getCurrentUser();
            const expectedUserId = currentUser.userId;
            await ensureSessionStopped(expectedUserId,targetSessionId,{
                intervalMs:pendingRecordingIntervalMs ?? recordIntervalMs,
                distanceMeters:pendingRecordingDistanceMeters ?? recordDistanceMeters,
                sharedOwners:pendingSessionShareOwnerValues,
            });
            if (await isLocationQueueSessionDiscarded(expectedUserId, targetSessionId)) {
                setDiscardRequested(true);
                Alert.alert("破棄処理中", "この記録は破棄を開始しています。「破棄を再開」を押してください。");
                return;
            }

            const saveIntent=await recordingLifecycle.prepareSave(expectedUserId,targetSessionId,sessionName);
            setSaveRequested(true);
            const confirmedSessionName=saveIntent.saveName ?? sessionName;


            const sessionLogs =
                await listLocationLogsBySessionId(targetSessionId);

            // 現在のユーザーに属するLocationLogだけを更新対象とする。
            const ownedLogs = sessionLogs.filter(
                (log) =>
                    log.userId === expectedUserId &&
                    log.recordingSessionId === targetSessionId,
            );

            const excludedCount = sessionLogs.length - ownedLogs.length;

            if (excludedCount > 0) {
                console.warn(
                    "[RecordingSecurity] Excluded non-owned LocationLogs from name update:",
                    {
                        excludedCount,
                    },
                );
            }

            // 対象が0件なら処理を中止する。
            // 他人のセッションを誤って集計・保存しないため。
            if (ownedLogs.length === 0) {
                console.warn("[RecordingSecurity] 保存対象のLocationLogがありません。");
                Alert.alert(
                    "保存できません",
                    "保存対象の地点を確認できませんでした。記録を保持しています。「記録を保留して閉じる」でホームに戻れます。",
                );
                return;
            }

            const locationLogModel = client.models.LocationLog as any;

            // 大量の同時更新を避け、25件単位で処理する。
            for (let index = 0; index < ownedLogs.length; index += 25) {
                // 更新直前に認証ユーザーが変わっていないか確認する。
                const userBeforeUpdate = await getCurrentUser();

                if (userBeforeUpdate.userId !== expectedUserId) {
                    throw new Error(
                        "[RecordingSecurity] 認証ユーザーが変更されたため保存を中止しました。",
                    );
                }

                const batch = ownedLogs.slice(index, index + 25);

                const updateResults = await Promise.all(
                    batch.map((log) =>
                        locationLogModel.update({
                            id: log.id,
                            recordingSessionName: confirmedSessionName,
                        }),
                    ),
                );

                if (updateResults.some((result) => result.errors)) {
                    console.error(
                        "[RecordingSecurity] LocationLog name update failed:",
                        updateResults,
                    );

                    throw new Error("アクティビティ名の更新に失敗しました。");
                }
            }

            // RecordingSessionの保存前にも認証ユーザーを確認する。
            const userBeforeSummary = await getCurrentUser();

            if (userBeforeSummary.userId !== expectedUserId) {
                throw new Error(
                    "[RecordingSecurity] 認証ユーザーが変更されたため集計を中止しました。",
                );
            }

            const continuationState = await getRecordingContinuationState();

            const matchingContinuationState =
                continuationState?.recordingSessionId === pendingSessionId
                    ? continuationState
                    : null;

            const pendingPlanStop = await planStopReceipts.read(expectedUserId);
            const matchingPlanStop = pendingPlanStop?.recordingSessionId === targetSessionId ? pendingPlanStop : null;
            const savedSummary = await upsertRecordingSessionSummary(
                pendingSessionId,
                confirmedSessionName,
                pendingSessionShareOwnerValues,
                pendingRecordingIntervalMs,
                pendingRecordingDistanceMeters,
                {
                    lastContinuationConfirmedAt:
                        matchingContinuationState?.lastConfirmedAt ?? undefined,

                    continuationConfirmationCount:
                        matchingContinuationState?.confirmationCount ??
                        undefined,

                    autoStoppedAt:
                        matchingPlanStop?.stoppedAt ?? matchingContinuationState?.autoStoppedAt ?? undefined,

                    autoStopReason: matchingPlanStop?.reason ?? (matchingContinuationState?.autoStoppedAt
                        ? "CONTINUATION_TIMEOUT"
                        : undefined),
                },
            );

            if (!savedSummary) {
                // Point names may already have been written before summary creation stopped.
                Alert.alert(
                    "保存できません",
                    "集計できる地点を確認できませんでした。記録を保持しています。「記録を保留して閉じる」でホームに戻れます。",
                );
                return;
            }

            /*
             * RecordingSession保存によって更新された
             * 今月のアクティビティ件数をホーム画面へ即時反映する。
             */
            if (
                typeof savedSummary?.currentMonthRecordedActivityCount === "number"
            ) {
                setCurrentMonthActivityCount(
                    savedSummary.currentMonthRecordedActivityCount,
                );
            } else {
                await loadCurrentMonthActivityUsage();
            }

            if (!savedSummary.id) throw new Error("保存結果を確認できません。記録を保持して再試行してください。");
            await recordingLifecycle.saved(expectedUserId,targetSessionId);
            await clearRecordingContinuationState(pendingSessionId);

            await planStopReceipts.acknowledge(expectedUserId, pendingSessionId!);
            setSessionNameModalVisible(false);
            setSessionNameInput("");
            setPendingSessionId(null);
            setPendingSessionShareOwnerValues([]);
            setPendingRecordingIntervalMs(null);
            setPendingRecordingDistanceMeters(null);

            Alert.alert("保存完了", "アクティビティ記録の保存が完了しました。");
        } catch (error) {
            console.error("Save session name error:", error);
            Alert.alert("保存エラー", "保存結果を確認できませんでした。「記録を保留して閉じる」でホームに戻れます。");
        } finally {
            sessionNameMutationRef.current = false;
            setSavingSessionName(false);
        }
    };

    const handleDiscardSession = async () => {
        if (!pendingSessionId || savingSessionName || sessionNameMutationRef.current) {
            return;
        }

        Keyboard.dismiss();
        // 削除操作開始時のセッションIDを固定する。
        const targetSessionId = pendingSessionId;

        try {
            sessionNameMutationRef.current = true;
            setSavingSessionName(true);

            // 現在のCognitoユーザーを取得する。
            const currentUser = await getCurrentUser();
            const expectedUserId = currentUser.userId;
            await ensureSessionStopped(expectedUserId,targetSessionId,{
                intervalMs:pendingRecordingIntervalMs ?? recordIntervalMs,
                distanceMeters:pendingRecordingDistanceMeters ?? recordDistanceMeters,
                sharedOwners:pendingSessionShareOwnerValues,
            });
            if (await requestDiscardStep(async () => ({
                data: await hasSessionSummary(expectedUserId, targetSessionId),
            }))) {
                if (await isLocationQueueSessionDiscarded(expectedUserId,targetSessionId)) {
                    // A legacy partial discard may already have a server fence. Keep all queued payloads held.
                    const current=await recordingLifecycle.read(expectedUserId,targetSessionId);
                    if(current?.state==="STOPPED") await recordingLifecycle.prepareDiscard(expectedUserId,targetSessionId);
                    throw new Error("保存済み記録と未完了の破棄が競合しています。追加削除・送信を行わず、データを保持しました。");
                }
                await recordingLifecycle.confirmExistingSaved(expectedUserId,targetSessionId);
                await planStopReceipts.acknowledge(expectedUserId,targetSessionId);
                setSessionNameModalVisible(false);
                setPendingSessionId(null);
                Alert.alert("記録を保護しました", "履歴にある記録のため破棄しません。アクティビティ履歴を確認してください。");
                return;
            }
            const receipt = await recordingLifecycle.read(expectedUserId, targetSessionId);
            if (receipt?.state === "SAVE_REQUESTED") {
                if (!await dismissEmptyPendingSave(expectedUserId, targetSessionId)) {
                    Alert.alert("保留を解除できません", "地点・未送信データ・処理中のデータが残っているか、状態を確認できません。記録を保持しています。");
                    return;
                }
                await planStopReceipts.acknowledge(expectedUserId, targetSessionId);
                await clearRecordingContinuationState(targetSessionId);
                sessionNameDeferredRef.current = false;
                setSessionNameModalVisible(false);
                setSessionNameInput("");
                setPendingSessionId(null);
                setPendingSessionShareOwnerValues([]);
                setPendingRecordingIntervalMs(null);
                setPendingRecordingDistanceMeters(null);
                Alert.alert("保留を解除しました", "保存できる地点がない記録を閉じました。");
                return;
            }
            await recordingLifecycle.prepareDiscard(expectedUserId,targetSessionId);

            await requestLocationQueueSessionDiscard(expectedUserId, targetSessionId);
            setDiscardRequested(true);
            setPendingDiscardSessionId(targetSessionId);

            // The server fences late uploads before deleting bounded chunks. Retrying
            // resumes the same operation, including zero-point/partially deleted sessions.
            const deadline = Date.now() + 90_000;
            let completed = false;
            do {
                if ((await getCurrentUser()).userId !== expectedUserId)
                    throw new Error("認証ユーザーが変更されたため破棄を中止しました。");
                completed = await requestDiscardStep(() => (client.mutations.discardRecordingSession as (
                    input: { recordingSessionId: string },
                ) => Promise<{ data?: boolean | null; errors?: { message: string }[] }>)(
                    { recordingSessionId: targetSessionId },
                ));
                if (!completed && Date.now() >= deadline)
                    throw new Error("破棄処理は途中まで完了しています。「破棄を再開」を押すと続きから再開できます。");
            } while (!completed);
            if ((await getCurrentUser()).userId !== expectedUserId)
                throw new Error("認証ユーザーが変更されたため後処理を中止しました。");
            await discardLocationQueueSession(expectedUserId, targetSessionId);
            await recordingLifecycle.discarded(expectedUserId,targetSessionId);
            await planStopReceipts.acknowledge(expectedUserId, targetSessionId);

            await clearRecordingContinuationState(targetSessionId);

            setDiscardRequested(false);
            setPendingDiscardSessionId(null);
            setSessionNameModalVisible(false);
            setSessionNameInput("");
            setPendingSessionId(null);
            setPendingSessionShareOwnerValues([]);
            setPendingRecordingIntervalMs(null);
            setPendingRecordingDistanceMeters(null);

            void Promise.all([
                recalculateCurrentUserSubscriptionUsage(),
                recalculateCurrentUserActivityAggregates(),
            ]).catch(error => console.error("Discard aggregate refresh failed:", error));
            console.log(
                "[RecordingSecurity] Recording session discarded successfully:",
                {
                    recordingSessionId: targetSessionId,
                },
            );
        } catch (error) {
            console.error("Discard session error:", error);

            Alert.alert(
                "削除エラー",
                error instanceof Error ? error.message : "アクティビティの破棄に失敗しました。通信状態を確認して再試行してください。",
            );
        } finally {
            sessionNameMutationRef.current = false;
            setSavingSessionName(false);
        }
    };

    // セッションIDに紐づくLocationLogを全件取得してセッション名を更新する
    const handleStopRecording: () => Promise<void> =
        useCallback(async (): Promise<void> => {
            if (stoppingRecording) {
                return;
            }

            if (recordingStartedAt) {
                const startedAtTime = new Date(recordingStartedAt).getTime();

                const stoppedSeconds = Math.floor(
                    (Date.now() - startedAtTime) / 1000,
                );

                setElapsedSeconds(stoppedSeconds);
            }

            setStoppingRecording(true);

            const stoppedShareUserName = liveShareUserName;

            const stoppedShareOwnerValues = selectedLiveShareUsers
                .map((user) => user.ownerValue)
                .filter((ownerValue): ownerValue is string => !!ownerValue);

            try {
                const finishedSessionId = await stopRecording();

                if (stoppedShareUserName) {
                    setLiveShareStatusMessage(
                        `自動記録を停止しました。現在地共有は継続中です: ${stoppedShareUserName}`,
                    );
                } else {
                    setLiveShareStatusMessage("自動記録を停止しました。");
                }

                if (!finishedSessionId) {
                    return;
                }

                setPendingSessionId(finishedSessionId);
                setPendingSessionShareOwnerValues(stoppedShareOwnerValues);
                setPendingRecordingIntervalMs(recordIntervalMs);
                setPendingRecordingDistanceMeters(recordDistanceMeters);
                setSessionNameInput("");
                setSessionNameModalVisible(true);
            } catch (error) {
                console.error("Stop recording error:", error);

                Alert.alert("停止エラー", "自動記録の停止処理に失敗しました。");
            } finally {
                setStoppingRecording(false);
            }
        }, [
            liveShareUserName,
            recordDistanceMeters,
            recordIntervalMs,
            recordingStartedAt,
            selectedLiveShareUsers,
            stopRecording,
            stoppingRecording,
        ]);

    const handleExportHeadlessDiagnostic = async (): Promise<void> => {
        if (exportingHeadlessDiagnostic) {
            return;
        }

        try {
            setExportingHeadlessDiagnostic(true);

            await exportHeadlessDiagnosticLog();
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);

            console.error("Headless diagnostic export error:", error);

            Alert.alert(
                "診断ログ出力エラー",
                `Headless診断ログを出力できませんでした。\n\n${message}`,
            );
        } finally {
            setExportingHeadlessDiagnostic(false);
        }
    };

    const handleExportSaveStateDiagnostic = async (): Promise<void> => {
        if (!__DEV__ || !pendingSessionId || sessionNameMutationRef.current || exportingHeadlessDiagnostic) return;

        const sessionId = pendingSessionId;
        setExportingHeadlessDiagnostic(true);
        try {
            const { userId } = await getCurrentUser();
            await exportSaveStateDiagnostic(userId, sessionId);
        } catch (error) {
            Alert.alert("保存状態の診断", error instanceof Error ? error.message : "診断を出力できませんでした。");
        } finally {
            setExportingHeadlessDiagnostic(false);
        }
    };

    const handleExportAdminQueueEvidence = async (): Promise<void> => {
        if (!isAdmin || !isAdminQueueEvidenceEnabled() || isRecording || exportingHeadlessDiagnostic) return;
        setExportingHeadlessDiagnostic(true);
        try {
            const user = await getCurrentUser();
            const profile = await findExistingUserProfile(user.userId);
            if (profile?.role !== "admin" || (await getCurrentUser()).userId !== user.userId) {
                throw new Error("管理者権限を確認できませんでした。");
            }
            await exportAdminQueueEvidence(user.userId);
        } catch (error) {
            Alert.alert("未送信データ診断", error instanceof Error ? error.message : "診断を出力できませんでした。");
        } finally {
            setExportingHeadlessDiagnostic(false);
        }
    };

    const handleReplayAdminQueueEvidence = async (): Promise<void> => {
        if (!isAdmin || !isAdminQueueEvidenceEnabled() || isRecording || !pendingSessionId || discardRequested || exportingHeadlessDiagnostic) return;
        setExportingHeadlessDiagnostic(true);
        try {
            const { userId } = await getCurrentUser();
            const profile = await findExistingUserProfile(userId);
            const receipt = await recordingLifecycle.read(userId, pendingSessionId);
            if (profile?.role !== "admin" || (await getCurrentUser()).userId !== userId || receipt?.state !== "STOPPED") {
                throw new Error("管理者と停止済みの対象記録を確認できませんでした。");
            }
            if (isQueueEvidenceUploadHeld(userId)) releaseQueueEvidenceUpload(userId);
            const { drainLocationQueueRepeatedly } = await import("../services/locationQueueUploadService");
            const result = await drainLocationQueueRepeatedly({
                userId,
                recordingSessionId: pendingSessionId,
                intervalMs: receipt.intervalMs,
                distanceMeters: receipt.distanceMeters,
                forceIncludeRecent: true,
            });
            Alert.alert("未送信データの再送", `送信 ${result.sentCount}件、重複 ${result.duplicateCount}件、残り ${result.remainingPendingCount ?? "未確認"}件（${result.stopReason}）`);
        } catch (error) {
            Alert.alert("未送信データの再送", error instanceof Error ? error.message : "再送を確認できませんでした。");
        } finally {
            setExportingHeadlessDiagnostic(false);
        }
    };

    const handleDebugSQLiteSkipReasons = async () => {
        try {
            const recordingSessionId = "session-1786392243158-zldkkj1c";

            await debugPrintLocationQueueSkipReasons(recordingSessionId);

            await debugPrintSaveConditionNotMetDetails(recordingSessionId);

            await debugPrintSaveThresholdTimeline(recordingSessionId);
        } catch (error) {
            console.error("SQLite skip reason debug failed:", error);
        }
    };

    // SQLite状態管理サービスのテスト（管理者・開発ビルド専用）
    const handleTestBackgroundRecordingStateStore = async (): Promise<void> => {
        try {
            console.log("[RecordingControlTest] Starting tests...");

            const { runBackgroundRecordingStateStoreTests } =
                await import("../tests/backgroundRecordingStateStore.test");

            await runBackgroundRecordingStateStoreTests();

            Alert.alert(
                "SQLite状態管理テスト",
                "すべてのテストが正常に終了しました。",
            );
        } catch (error) {
            console.error("[RecordingControlTest] Failed:", error);

            Alert.alert(
                "SQLite状態管理テスト失敗",
                error instanceof Error ? error.message : String(error),
            );
        }
    };

    const confirmStopRecording = useCallback((): void => {
        if (stoppingRecording) {
            return;
        }

        Alert.alert(
            "自動記録を停止しますか？",
            "自動記録を停止すると、このアクティビティの位置情報記録が終了します。",
            [
                {
                    text: "キャンセル",
                    style: "cancel",
                },
                {
                    text: "停止する",
                    style: "destructive",
                    onPress: () => {
                        void handleStopRecording();
                    },
                },
            ],
        );
    }, [handleStopRecording, stoppingRecording]);

    useEffect(() => {
        /*
         * 記録停止済みの場合は、
         * staleなcontinuationPromptが残っていても
         * 継続確認Alertを表示しない。
         */
        if (!isRecording || !continuationPrompt?.confirmationRequired) {
            continuationAlertKeyRef.current = null;
            return;
        }

        const alertKey = `${continuationPrompt.recordingSessionId}:${
            continuationPrompt.confirmationRequestedAt ?? ""
        }`;

        if (continuationAlertKeyRef.current === alertKey) {
            return;
        }

        continuationAlertKeyRef.current = alertKey;

        const messageLines: string[] = [];

        if (continuationPrompt.requestedElapsedHours > 0) {
            messageLines.push(
                `記録開始から${continuationPrompt.requestedElapsedHours}時間経過しています。`,
            );
        }

        if (continuationPrompt.requestedPointMilestone > 0) {
            messageLines.push(
                `${continuationPrompt.savedPointCount.toLocaleString()}ポイント記録しています。`,
            );
        }

        messageLines.push(
            "継続しますか？",
            "3分以内に「継続します」を押さない場合は、自動記録を停止します。",
        );

        Alert.alert(
            "自動記録を継続しますか？",
            messageLines.join("\n"),
            [
                {
                    text: "停止する",
                    style: "destructive",
                    onPress: () => {
                        continuationAlertKeyRef.current = null;
                        void handleStopRecording();
                    },
                },
                {
                    text: "継続します",
                    onPress: () => {
                        continuationAlertKeyRef.current = null;
                        void confirmContinuation();
                    },
                },
            ],
            { cancelable: false },
        );
    }, [
        isRecording,
        continuationPrompt,
        confirmContinuation,
        handleStopRecording,
    ]);

    useEffect(() => {
        if (!autoStoppedSessionId) {
            handledAutoStoppedSessionIdRef.current = null;
            return;
        }

        if (handledAutoStoppedSessionIdRef.current === autoStoppedSessionId) {
            return;
        }

        handledAutoStoppedSessionIdRef.current = autoStoppedSessionId;

        const finalizeAutoStoppedSession = async () => {
            const stoppedShareOwnerValues = selectedLiveShareUsers
                .map((user) => user.ownerValue)
                .filter((ownerValue): ownerValue is string => !!ownerValue);

            try {
                const continuationState = await getRecordingContinuationState();

                const matchingContinuationState =
                    continuationState?.recordingSessionId ===
                    autoStoppedSessionId
                        ? continuationState
                        : null;

                /*
                 * セッション名入力前でも、自動停止状態を先にDBへ確定する。
                 * 後から名前を保存した場合は同じRecordingSessionを更新する。
                 */
                await upsertRecordingSessionSummary(
                    autoStoppedSessionId,
                    null,
                    stoppedShareOwnerValues,
                    recordIntervalMs,
                    recordDistanceMeters,
                    {
                        lastContinuationConfirmedAt:
                            matchingContinuationState?.lastConfirmedAt ?? null,

                        continuationConfirmationCount:
                            matchingContinuationState?.confirmationCount ?? 0,

                        autoStoppedAt:
                            matchingContinuationState?.autoStoppedAt ??
                            new Date().toISOString(),

                        autoStopReason: "CONTINUATION_TIMEOUT",
                    },
                );
            } catch (error) {
                console.error(
                    "Finalize auto-stopped RecordingSession error:",
                    error,
                );

                /*
                 * RecordingSession更新に失敗しても、
                 * セッション名入力と停止通知は表示する。
                 */
            }

            setPendingSessionId(autoStoppedSessionId);
            setPendingSessionShareOwnerValues(stoppedShareOwnerValues);
            setPendingRecordingIntervalMs(recordIntervalMs);
            setPendingRecordingDistanceMeters(recordDistanceMeters);
            setSessionNameInput("");
            setSessionNameModalVisible(true);

            // Recipient selection is not proof that sharing is currently enabled.
            // Keep this historical notice about recording only.
            setLiveShareStatusMessage(
                "継続確認がなかったため自動記録を停止しました。",
            );

            Alert.alert(
                "自動記録を停止しました",
                "継続確認から3分以内に操作がなかったため、自動記録を停止しました。",
            );

            await clearAutoStoppedSession();
        };

        void finalizeAutoStoppedSession();
    }, [
        autoStoppedSessionId,
        clearAutoStoppedSession,
        recordDistanceMeters,
        recordIntervalMs,
        selectedLiveShareUsers,
    ]);

    const showPendingLifecycle = useCallback(async () => {
        if (AppState.currentState!=="active" || isRecording || sessionNameMutationRef.current || sessionNameDeferredRef.current || sessionNameModalVisible) return;
        const owner=await getCurrentUser();
        const [receipt]=await recordingLifecycle.pending(owner.userId);
        if ((await getCurrentUser()).userId!==owner.userId || !receipt) { setPendingLifecycleStop(null); return; }
        if (receipt.state==="STOP_REQUESTED") { setPendingLifecycleStop(receipt); return; }
        const status=await getBackgroundRecordingStatus();
        if (status.state?.isRecording) return;
        if (status.state?.userId && status.state.userId!==owner.userId) return;
        if ((await getCurrentUser()).userId!==owner.userId || AppState.currentState!=="active" || sessionNameDeferredRef.current) return;
        setPendingLifecycleStop(null);
        setPendingSessionId(receipt.sessionId);
        setPendingSessionShareOwnerValues(receipt.sharedOwners);
        setPendingRecordingIntervalMs(receipt.intervalMs);
        setPendingRecordingDistanceMeters(receipt.distanceMeters);
        setDiscardRequested(receipt.state==="DISCARD_REQUESTED");
        setSaveRequested(receipt.state==="SAVE_REQUESTED");
        setSessionNameInput(receipt.saveName ?? "");
        setSessionNameModalVisible(true);
    },[isRecording,sessionNameModalVisible]);

    useFocusEffect(useCallback(()=>{
        void showPendingLifecycle().catch(error=>console.error("Restore recording stop receipt error:",error));
    },[showPendingLifecycle]));
    useEffect(()=>{
        const sub=AppState.addEventListener("change",state=>{
            if(state==="active") void showPendingLifecycle().catch(error=>console.error("Restore recording lifecycle error:",error));
        });
        return ()=>sub.remove();
    },[showPendingLifecycle]);

    const showPendingPlanStop = useCallback(async () => {
        if (AppState.currentState !== "active" || sessionNameMutationRef.current || sessionNameDeferredRef.current || sessionNameModalVisible) return;
        const owner = await getCurrentUser();
        let receipt = await planStopReceipts.read(owner.userId);
        if (!receipt) return;
        const lifecycle=await recordingLifecycle.read(owner.userId,receipt.recordingSessionId);
        if (lifecycle?.state==="SAVED" || lifecycle?.state==="DISCARDED") {
            await planStopReceipts.acknowledge(owner.userId,receipt.recordingSessionId);
            return;
        }
        const status = await getBackgroundRecordingStatus();
        // A failed stop or a different live recording must never be finalized here.
        if (status.state?.isRecording) return;
        if (status.state?.userId && status.state.userId !== owner.userId) return;
        if ((await getCurrentUser()).userId !== owner.userId) return;
        if (receipt.phase === "stopping")
            receipt = await planStopReceipts.ready(owner.userId, receipt.recordingSessionId);
        if (!receipt || AppState.currentState !== "active" || (await getCurrentUser()).userId !== owner.userId || sessionNameDeferredRef.current) return;
        const key = `${receipt.userId}:${receipt.recordingSessionId}`;
        if (handledPlanLimitAutoStopKeyRef.current === key) return;
        handledPlanLimitAutoStopKeyRef.current = key;
        setPendingSessionId(receipt.recordingSessionId);
        setPendingSessionShareOwnerValues(receipt.sharedOwners);
        setPendingRecordingIntervalMs(receipt.intervalMs);
        setPendingRecordingDistanceMeters(receipt.distanceMeters);
        setSessionNameInput("");
        setSessionNameModalVisible(true);
        setPlanLimitStatusMessage(receipt.reason === "FREE_PLAN_DURATION_LIMIT"
            ? "無料プランの1アクティビティあたり2時間の上限に達したため、自動記録を停止しました。"
            : "無料プランの1アクティビティあたり1,000ポイントの上限に達したため、自動記録を停止しました。");
        // The durable receipt remains until name-save or discard has actually succeeded.
        await clearPlanLimitAutoStop();
    }, [sessionNameModalVisible, clearPlanLimitAutoStop]);

    useFocusEffect(useCallback(() => {
        void showPendingPlanStop().catch(error => console.error("Restore plan-stop receipt error:", error));
    }, [showPendingPlanStop]));

    useEffect(() => {
        const restore = () => void showPendingPlanStop().catch(error => console.error("Restore plan-stop receipt error:", error));
        if (planLimitAutoStop) restore();
        const subscription = AppState.addEventListener("change", state => { if (state === "active") restore(); });
        return () => subscription.remove();
    }, [planLimitAutoStop, showPendingPlanStop]);

    const backgroundHeartbeatDisplay = useMemo(() => {
        if (!backgroundHeartbeatStatus) {
            return null;
        }

        if (backgroundHeartbeatStatus.invalidStoredValue) {
            return {
                statusText: "保存されたheartbeatが不正です",
                detailLines: [],
            };
        }

        const heartbeat = backgroundHeartbeatStatus.heartbeat;

        if (!heartbeat) {
            return {
                statusText: "heartbeatはまだ記録されていません",
                detailLines: [
                    "バックグラウンドタスクが一度も呼ばれていない可能性があります。",
                ],
            };
        }

        const ageSeconds =
            backgroundHeartbeatStatus.ageMs === null
                ? null
                : Math.floor(backgroundHeartbeatStatus.ageMs / 1000);

        const detailLines = [
            `最終実行: ${formatDateTime(heartbeat.taskFiredAt)}`,
            `経過時間: ${
                ageSeconds === null
                    ? "不明"
                    : ageSeconds < 60
                      ? `${ageSeconds}秒`
                      : `${Math.floor(ageSeconds / 60)}分${ageSeconds % 60}秒`
            }`,
            `受信地点数: ${heartbeat.locationsLength}件`,
            `最終heartbeat時の記録中判定: ${
                heartbeat.isRecording ? "はい" : "いいえ"
            }`,
            `最終heartbeat時のタスクエラー: ${heartbeat.hasTaskError ? "あり" : "なし"}`,
            `セッション一致: ${
                activeRecordingSessionId &&
                heartbeat.recordingSessionId === activeRecordingSessionId
                    ? "一致"
                    : heartbeat.recordingSessionId
                      ? "不一致"
                      : "セッションIDなし"
            }`,
        ];

        return {
            statusText: "heartbeatを取得しました",
            detailLines,
        };
    }, [activeRecordingSessionId, backgroundHeartbeatStatus]);

    const backgroundHeartbeatCheckedAtText =
        backgroundHeartbeatCheckedAt === null
            ? null
            : formatDateTime(
                  new Date(backgroundHeartbeatCheckedAt).toISOString(),
              );

    const canOpenRecordingMap =
        isRecording && Boolean(activeRecordingSessionId);

    const handleOpenRecordingMap = () => {
        if (!activeRecordingSessionId) {
            return;
        }

        navigation.navigate("LocationMap", {
            recordingSessionId: activeRecordingSessionId,
            recordingIntervalMs: recordIntervalMs,
            recordingDistanceMeters: recordDistanceMeters,
        });
    };

    const handleOpenSharedLiveLocationMap = () => {
        navigation.navigate("LiveLocationMap");
    };

    useEffect(() => {
        void ensureUserProfile();
    }, []);

    const backfillProgressText = useMemo(() => {
        if (!backfillingSessions) {
            return "";
        }

        if (!backfillProgress) {
            return "処理を開始しています...";
        }

        switch (backfillProgress.phase) {
            case "loadingLocationLogs":
                return backfillProgress.loadedLocationLogCount > 0
                    ? `LocationLogを取得中... ${backfillProgress.loadedLocationLogCount.toLocaleString()}件`
                    : "LocationLogを取得中...";

            case "processingSessions":
                return `${backfillProgress.processedSessionCount} / ${backfillProgress.totalSessionCount} セッション処理中`;

            case "recalculatingAggregates":
                return "月間・トータル集計を更新中...";

            default:
                return "アクティビティ履歴を作成中...";
        }
    }, [backfillingSessions, backfillProgress]);

    const autoReclassificationProgressText = useMemo(() => {
        if (!reclassifyingAutoSessions) {
            return "";
        }

        if (!autoReclassificationProgress) {
            return "再評価を開始しています...";
        }

        switch (autoReclassificationProgress.phase) {
            case "loadingRecordingSessions":
                return autoReclassificationProgress.loadedRecordingSessionCount >
                    0
                    ? `RecordingSessionを取得中... ${autoReclassificationProgress.loadedRecordingSessionCount.toLocaleString()}件`
                    : "RecordingSessionを取得中...";

            case "loadingLocationLogs":
                return autoReclassificationProgress.loadedLocationLogCount > 0
                    ? `LocationLogを取得中... ${autoReclassificationProgress.loadedLocationLogCount.toLocaleString()}件`
                    : "LocationLogを取得中...";

            case "reclassifyingSessions":
                return `AUTO区分を再評価中... ${autoReclassificationProgress.processedSessionCount} / ${autoReclassificationProgress.totalSessionCount}`;

            case "recalculatingAggregates":
                return "月間・トータル集計を再計算中...";

            default:
                return "AUTO区分を再評価中...";
        }
    }, [reclassifyingAutoSessions, autoReclassificationProgress]);

    const handleBackfillRecordingSessions = async () => {
        if (backfillingSessions || isRecording) {
            return;
        }

        Alert.alert(
            "アクティビティ履歴を作成",
            "過去の位置情報ログからアクティビティ履歴を作成しますか？",
            [
                {
                    text: "キャンセル",
                    style: "cancel",
                },
                {
                    text: "実行",
                    onPress: async () => {
                        try {
                            setBackfillingSessions(true);
                            setBackfillProgress({
                                phase: "loadingLocationLogs",
                                loadedLocationLogCount: 0,
                                processedSessionCount: 0,
                                totalSessionCount: 0,
                                createdOrUpdatedCount: 0,
                                failedCount: 0,
                                currentRecordingSessionId: null,
                            });

                            const result =
                                await backfillRecordingSessionsFromLocationLogs(
                                    (progress) => {
                                        setBackfillProgress(progress);
                                    },
                                );

                            const failureDetails =
                                result.failures.length > 0
                                    ? [
                                          "",
                                          "失敗内容:",
                                          ...result.failures
                                              .slice(0, 3)
                                              .map(
                                                  (failure) =>
                                                      `${failure.recordingSessionId}: ${failure.errorMessage}`,
                                              ),
                                      ]
                                    : [];

                            Alert.alert(
                                "作成完了",
                                [
                                    `LocationLog: ${result.locationLogCount}件`,
                                    `対象セッション: ${result.targetSessionCount}件`,
                                    `作成・更新: ${result.createdOrUpdatedCount}件`,
                                    `失敗: ${result.failedCount}件`,
                                    `対象外ログ: ${result.skippedLogCount}件`,
                                    ...failureDetails,
                                ].join("\n"),
                            );
                        } catch (error) {
                            console.error(
                                "RecordingSession backfill error:",
                                error,
                            );

                            Alert.alert(
                                "作成エラー",
                                "過去ログからアクティビティ履歴を作成できませんでした。",
                            );
                        } finally {
                            setBackfillingSessions(false);
                            setBackfillProgress(null);
                        }
                    },
                },
            ],
        );
    };

    const handleReclassifyAutoActivitySessions = async () => {
        if (reclassifyingAutoSessions || backfillingSessions || isRecording) {
            return;
        }

        Alert.alert(
            "AUTO区分を再評価",
            [
                "AUTO判定されている既存のアクティビティを、",
                "現在の判定ロジックで再評価します。",
                "",
                "手動で変更した区分（MANUAL）は変更されません。",
                "",
                "実行しますか？",
            ].join("\n"),
            [
                {
                    text: "キャンセル",
                    style: "cancel",
                },
                {
                    text: "実行",
                    onPress: () => {
                        void (async () => {
                            try {
                                setReclassifyingAutoSessions(true);

                                setAutoReclassificationProgress({
                                    phase: "loadingRecordingSessions",
                                    loadedRecordingSessionCount: 0,
                                    loadedLocationLogCount: 0,
                                    processedSessionCount: 0,
                                    totalSessionCount: 0,
                                    changedSessionCount: 0,
                                    unchangedSessionCount: 0,
                                    updatedLocationLogCount: 0,
                                    skippedUnchangedLocationLogCount: 0,
                                    failedCount: 0,
                                    currentRecordingSessionId: null,
                                    currentRecordingSessionName: null,
                                });

                                const result =
                                    await reclassifyCurrentUserAutoActivitySessions(
                                        (progress) => {
                                            setAutoReclassificationProgress(
                                                progress,
                                            );
                                        },
                                    );

                                const failureDetails =
                                    result.failures.length > 0
                                        ? [
                                              "",
                                              "失敗内容:",
                                              ...result.failures
                                                  .slice(0, 3)
                                                  .map(
                                                      (failure) =>
                                                          `${failure.recordingSessionId}: ${failure.errorMessage}`,
                                                  ),
                                          ]
                                        : [];

                                Alert.alert(
                                    "再評価完了",
                                    [
                                        `LocationLog走査: ${result.locationLogCount.toLocaleString()}件`,
                                        `AUTO対象: ${result.targetSessionCount}件`,
                                        `再評価成功: ${result.reclassifiedCount}件`,
                                        `区分変更あり: ${result.changedSessionCount}件`,
                                        `区分変更なし: ${result.unchangedSessionCount}件`,
                                        `LocationLog更新: ${result.updatedLocationLogCount.toLocaleString()}件`,
                                        `LocationLog更新省略: ${result.skippedUnchangedLocationLogCount.toLocaleString()}件`,
                                        `失敗: ${result.failedCount}件`,
                                        ...failureDetails,
                                    ].join("\n"),
                                );

                                /*
                                 * 再評価によって当月件数が変わる可能性があるため、
                                 * Home画面表示も更新する。
                                 */
                                await loadCurrentMonthActivityUsage();
                            } catch (error) {
                                console.error(
                                    "AUTO activity reclassification error:",
                                    error,
                                );

                                Alert.alert(
                                    "再評価エラー",
                                    "AUTO判定のアクティビティを再評価できませんでした。",
                                );
                            } finally {
                                setReclassifyingAutoSessions(false);
                                setAutoReclassificationProgress(null);
                            }
                        })();
                    },
                },
            ],
        );
    };

    return (
        <KeyboardAvoidingView
            style={styles.keyboardAvoiding}
            behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
            <ScrollView
                ref={homeScrollRef}
                contentContainerStyle={styles.container}
                keyboardShouldPersistTaps="handled"
            >
                <View style={styles.homeHeader}>
                    <View style={styles.homeHeaderBrand}>
                        <MaterialCommunityIcons
                            name="map-marker-path"
                            size={27}
                            color="#ffffff"
                        />

                        <Text style={styles.homeHeaderTitle}>AcLog Fit</Text>
                    </View>

                    <Pressable
                        style={({ pressed }) => [
                            styles.homeHeaderUser,
                            pressed && styles.homeHeaderUserPressed,
                        ]}
                        onPress={() => navigation.navigate("Profile")}
                    >
                        <Text
                            style={styles.homeHeaderUserName}
                            numberOfLines={1}
                        >
                            {loginUserName}
                        </Text>

                        {loginUserIconUrl ? (
                            <Image
                                source={{ uri: loginUserIconUrl }}
                                style={styles.homeHeaderUserIcon}
                            />
                        ) : (
                            <View style={styles.homeHeaderUserIconPlaceholder}>
                                <Text
                                    style={
                                        styles.homeHeaderUserIconPlaceholderText
                                    }
                                >
                                    {loginUserName.slice(0, 1)}
                                </Text>
                            </View>
                        )}
                    </Pressable>
                </View>

                {pendingLifecycleStop && !sessionNameModalVisible && (
                    <View style={styles.pendingDiscardBox}>
                        <Text style={styles.modalDescription}>記録の停止処理が未完了です。データは保持されています。</Text>
                        <AppButton title={retryingLifecycleStop ? "停止確認中..." : "停止処理を再開"} disabled={retryingLifecycleStop} onPress={() => {
                            if (retryingLifecycleStop) return;
                            setRetryingLifecycleStop(true);
                            void (async()=>{
                                const user=await getCurrentUser();
                                if(user.userId!==pendingLifecycleStop.userId) throw new Error("記録の所有者が変わりました。");
                                await retryRecordingStop(pendingLifecycleStop);
                                await showPendingLifecycle();
                            })().catch(error=>Alert.alert("停止エラー",error instanceof Error ? error.message : "データを保持して停止処理を中断しました。"))
                                .finally(()=>setRetryingLifecycleStop(false));
                        }} />
                    </View>
                )}

                {pendingSessionId && !isRecording && !sessionNameModalVisible && sessionNameDeferredRef.current && (
                    <View style={styles.pendingDiscardBox}>
                        <Text style={styles.modalDescription}>保留中の記録があります。</Text>
                        <AppButton title="保留中の記録を開く" onPress={resumeSessionName} />
                    </View>
                )}

                {pendingDiscardSessionId && !pendingSessionId && !isRecording && !sessionNameModalVisible && (
                    <View style={styles.pendingDiscardBox}>
                        <Text style={styles.modalDescription}>未完了のアクティビティ破棄があります。</Text>
                        <AppButton title="破棄を再開" onPress={() => {
                            setPendingSessionId(pendingDiscardSessionId);
                            setDiscardRequested(true);
                            setSessionNameModalVisible(true);
                        }} />
                    </View>
                )}

                {appVersionCheckResult?.updateAvailable &&
                    !updateCardDismissed && (
                        <View style={styles.appUpdateCard}>
                            <View style={styles.appUpdateCardHeader}>
                                <MaterialCommunityIcons
                                    name="update"
                                    size={24}
                                    color="#0e7185"
                                />

                                <Text style={styles.appUpdateCardTitle}>
                                    新しいバージョンがあります
                                </Text>
                            </View>

                            <Text style={styles.appUpdateCardMessage}>
                                {appVersionCheckResult.message ||
                                    (Platform.OS === "ios"
                                        ? "AcLog Fitの最新版をApp Storeからインストールしてください。"
                                        : "AcLog Fitの最新版をGoogle Playからインストールしてください。")}
                            </Text>

                            <Text style={styles.appUpdateCardVersion}>
                                現在: Build {appVersionCheckResult.currentBuild}
                                {"\n"}
                                最新: Build {appVersionCheckResult.latestBuild}
                            </Text>

                            <Pressable
                                style={styles.appUpdateButton}
                                onPress={() => {
                                    void handleOpenAppStore();
                                }}
                            >
                                <MaterialCommunityIcons
                                    name={
                                        Platform.OS === "ios"
                                            ? "apple"
                                            : "google-play"
                                    }
                                    size={20}
                                    color="#ffffff"
                                />

                                <Text style={styles.appUpdateButtonText}>
                                    {Platform.OS === "ios"
                                        ? "App Storeで更新する"
                                        : "Google Playで更新する"}
                                </Text>
                            </Pressable>

                            {!appVersionCheckResult.updateRequired && (
                                <Pressable
                                    onPress={() => setUpdateCardDismissed(true)}
                                >
                                    <Text style={styles.appUpdateDismissText}>
                                        あとで
                                    </Text>
                                </Pressable>
                            )}
                        </View>
                    )}

                <View
                    ref={sharingTourRef}
                    collapsable={false}
                    style={styles.liveShareBox}
                >
                    <Text style={styles.liveShareTitle}>
                        リアルタイム共有先
                    </Text>

                    <Pressable
                        style={[
                            styles.liveShareSelectButton,
                            recordingControlsLocked && styles.appButtonDisabled,
                        ]}
                        onPress={openLiveShareModal}
                        disabled={recordingControlsLocked}
                    >
                        <Text style={styles.liveShareSelectButtonText}>
                            {selectedLiveShareUsers.length > 0
                                ? `${selectedLiveShareUsers.length}人を選択中`
                                : "共有先ユーザーを選択"}
                        </Text>
                    </Pressable>

                    {selectedLiveShareUsers.length > 0 && (
                        <Text style={styles.liveShareSelectedUserName}>
                            共有先ユーザー
                        </Text>
                    )}

                    {selectedLiveShareUsers.length > 0 && (
                        <View style={styles.liveShareUserIconRow}>
                            {selectedLiveShareUsers.map((user) => {
                                const userName =
                                    user.displayName ||
                                    user.email ||
                                    "名前未設定";

                                const iconUrl = liveShareUserIconUrls[user.id];

                                return (
                                    <View
                                        key={user.id}
                                        style={styles.liveShareUserIconItem}
                                    >
                                        {iconUrl ? (
                                            <Image
                                                source={{ uri: iconUrl }}
                                                style={styles.liveShareUserIcon}
                                                resizeMode="cover"
                                            />
                                        ) : (
                                            <View
                                                style={
                                                    styles.liveShareUserIconPlaceholder
                                                }
                                            >
                                                <Text
                                                    style={
                                                        styles.liveShareUserIconPlaceholderText
                                                    }
                                                >
                                                    {userName.slice(0, 1)}
                                                </Text>
                                            </View>
                                        )}

                                        <Text
                                            style={styles.liveShareUserIconName}
                                            numberOfLines={1}
                                        >
                                            {userName}
                                        </Text>
                                    </View>
                                );
                            })}
                        </View>
                    )}

                    {selectedLiveShareUsers.length > 0 && (
                        <Pressable
                            style={[
                                styles.liveShareClearButton,
                                recordingControlsLocked &&
                                    styles.appButtonDisabled,
                            ]}
                            onPress={clearLiveShareUsers}
                            disabled={recordingControlsLocked}
                        >
                            <Text style={styles.liveShareClearButtonText}>
                                共有先をすべて解除
                            </Text>
                        </Pressable>
                    )}

                    {hasStaleLiveSharingState &&
                        selectedLiveShareUsers.length === 0 && (
                            <View style={styles.staleLiveSharingBox}>
                                <Text style={styles.staleLiveSharingText}>
                                    画面上では共有していませんが、
                                    Background側に現在地共有状態が残っています。
                                </Text>

                                <Pressable
                                    style={({ pressed }) => [
                                        styles.liveShareClearButton,
                                        pressed && styles.buttonPressed,
                                        clearingStaleLiveSharing &&
                                            styles.appButtonDisabled,
                                    ]}
                                    onPress={() => {
                                        void handleClearStaleLiveSharing();
                                    }}
                                    disabled={clearingStaleLiveSharing}
                                >
                                    <MaterialCommunityIcons
                                        name="stop"
                                        size={26}
                                        color="#ffffff"
                                    />

                                    <Text
                                        style={[
                                            styles.autoRecordButtonText,
                                            styles.autoRecordStopButtonText,
                                        ]}
                                    >
                                        {stoppingRecording
                                            ? "停止処理中..."
                                            : "自動記録停止"}
                                    </Text>
                                </Pressable>
                            </View>
                        )}

                    {selectedLiveShareUsers.length > 0 && (
                        <View style={styles.liveShareStatusActiveBox}>
                            <Text style={styles.liveShareStatusActiveText}>
                                現在地を共有中: {liveShareUserName}
                            </Text>
                        </View>
                    )}

                    {selectedLiveShareUsers.length === 0 &&
                        liveShareStatusMessage.length > 0 && (
                            <View style={styles.liveShareStatusStoppedBox}>
                                <Text style={styles.liveShareStatusStoppedText}>
                                    {liveShareStatusMessage}
                                </Text>
                            </View>
                        )}
                </View>

                <View style={styles.autoRecordBox}>
                    <View style={styles.autoRecordHeader}>
                        <Text style={styles.autoRecordTitle}>自動記録</Text>

                        <View style={styles.recordingStatusArea}>
                            {isRecording ? (
                                <Animated.View
                                    style={[
                                        styles.recordingBadge,
                                        {
                                            opacity: recordingBlinkAnim,
                                        },
                                    ]}
                                >
                                    <View style={styles.recordingDot} />
                                    <Text style={styles.recordingBadgeText}>
                                        記録中
                                    </Text>
                                </Animated.View>
                            ) : (
                                <View style={styles.stoppedBadge}>
                                    <View style={styles.stoppedDot} />
                                    <Text style={styles.stoppedBadgeText}>
                                        停止中
                                    </Text>
                                </View>
                            )}
                        </View>
                    </View>
                    {recordingStartedAt && (
                        <View style={styles.recordingTimeBox}>
                            <Text style={styles.autoRecordStatus}>
                                開始時刻: {formatDateTime(recordingStartedAt)}
                            </Text>

                            <Text style={styles.autoRecordStatus}>
                                経過時間: {formatElapsedTime(elapsedSeconds)}
                            </Text>
                        </View>
                    )}
                    {stoppingRecording && (
                        <View style={styles.stoppingRecordingBox}>
                            <Text style={styles.stoppingRecordingText}>
                                自動記録を停止中です。しばらくお待ちください...
                            </Text>
                        </View>
                    )}
                    <View style={styles.settingBlock}>
                        <Text style={styles.settingTitle}>記録頻度</Text>

                        <View style={styles.optionRow}>
                            {RECORD_INTERVAL_OPTIONS.map((option) => {
                                const selected =
                                    recordIntervalMs === option.value;

                                const allowed = isRecordingIntervalAllowed(
                                    subscriptionTier,
                                    option.value,
                                );

                                const premiumLocked = !allowed;

                                return (
                                    <Pressable
                                        key={option.value}
                                        disabled={recordingControlsLocked}
                                        style={[
                                            styles.optionButton,
                                            selected &&
                                                styles.optionButtonSelected,
                                            premiumLocked &&
                                                styles.optionButtonPremiumLocked,
                                            recordingControlsLocked &&
                                                styles.optionButtonDisabled,
                                        ]}
                                        onPress={() => {
                                            if (!allowed) {
                                                Alert.alert(
                                                    "Premium機能",
                                                    `${option.label}間隔の記録はPremiumプランで利用できます。\n\n無料プランでは30秒以上の記録間隔を選択できます。`,
                                                );

                                                return;
                                            }

                                            setRecordIntervalMs(option.value);
                                        }}
                                    >
                                        <Text
                                            style={[
                                                styles.optionButtonText,
                                                selected &&
                                                    styles.optionButtonTextSelected,
                                                premiumLocked &&
                                                    styles.optionButtonTextPremiumLocked,
                                            ]}
                                        >
                                            {option.label}
                                            {premiumLocked ? " ★" : ""}
                                        </Text>
                                    </Pressable>
                                );
                            })}
                        </View>
                    </View>
                    <View style={styles.settingBlock}>
                        <Text style={styles.settingTitle}>
                            記録する移動距離
                        </Text>

                        <View style={styles.optionRow}>
                            {DISTANCE_OPTIONS.map((option) => {
                                const selected =
                                    recordDistanceMeters === option.value;

                                const allowed = isRecordingDistanceAllowed(
                                    subscriptionTier,
                                    option.value,
                                );

                                const premiumLocked = !allowed;

                                return (
                                    <Pressable
                                        key={option.value}
                                        disabled={recordingControlsLocked}
                                        style={[
                                            styles.optionButton,
                                            selected &&
                                                styles.optionButtonSelected,
                                            premiumLocked &&
                                                styles.optionButtonPremiumLocked,
                                            recordingControlsLocked &&
                                                styles.optionButtonDisabled,
                                        ]}
                                        onPress={() => {
                                            if (!allowed) {
                                                Alert.alert(
                                                    "Premium機能",
                                                    `${option.label}の高密度記録はPremiumプランで利用できます。\n\n無料プランでは50m以上の移動距離を選択できます。`,
                                                );

                                                return;
                                            }

                                            setRecordDistanceMeters(
                                                option.value,
                                            );
                                        }}
                                    >
                                        <Text
                                            style={[
                                                styles.optionButtonText,
                                                selected &&
                                                    styles.optionButtonTextSelected,
                                                premiumLocked &&
                                                    styles.optionButtonTextPremiumLocked,
                                            ]}
                                        >
                                            {option.label}
                                            {premiumLocked ? " ★" : ""}
                                        </Text>
                                    </Pressable>
                                );
                            })}
                        </View>
                    </View>

                    {isAdmin && (
                        <View style={styles.backgroundHeartbeatBox}>
                            <Text style={styles.backgroundHeartbeatTitle}>
                                バックグラウンドタスク診断
                            </Text>

                            <Pressable
                                style={({ pressed }) => [
                                    styles.backgroundHeartbeatButton,
                                    pressed &&
                                        !checkingBackgroundHeartbeat &&
                                        styles.buttonPressed,
                                    checkingBackgroundHeartbeat &&
                                        styles.appButtonDisabled,
                                ]}
                                onPress={() => {
                                    void handleCheckBackgroundHeartbeat();
                                }}
                                disabled={checkingBackgroundHeartbeat}
                            >
                                <Text
                                    style={styles.backgroundHeartbeatButtonText}
                                >
                                    {checkingBackgroundHeartbeat
                                        ? "heartbeat確認中..."
                                        : "heartbeatを確認"}
                                </Text>
                            </Pressable>

                            {backgroundHeartbeatDisplay && (
                                <View style={styles.backgroundHeartbeatResult}>
                                    <Text
                                        style={
                                            styles.backgroundHeartbeatStatusText
                                        }
                                    >
                                        {backgroundHeartbeatDisplay.statusText}
                                    </Text>

                                    {backgroundHeartbeatDisplay.detailLines.map(
                                        (line) => (
                                            <Text
                                                key={line}
                                                style={
                                                    styles.backgroundHeartbeatDetailText
                                                }
                                            >
                                                {line}
                                            </Text>
                                        ),
                                    )}

                                    {backgroundHeartbeatCheckedAtText && (
                                        <Text
                                            style={
                                                styles.backgroundHeartbeatCheckedText
                                            }
                                        >
                                            確認時刻:{" "}
                                            {backgroundHeartbeatCheckedAtText}
                                        </Text>
                                    )}
                                </View>
                            )}

                            {backgroundStageDiagnostic && (
                                <View style={styles.backgroundHeartbeatResult}>
                                    <Text
                                        style={
                                            styles.backgroundHeartbeatStatusText
                                        }
                                    >
                                        Background Task ステージ診断
                                    </Text>

                                    <Text
                                        style={
                                            styles.backgroundHeartbeatDetailText
                                        }
                                    >
                                        診断レコード数:{" "}
                                        {backgroundStageDiagnostic.totalCount}件
                                    </Text>

                                    <Text
                                        style={
                                            styles.backgroundHeartbeatDetailText
                                        }
                                    >
                                        未完了イベント数:{" "}
                                        {
                                            backgroundStageDiagnostic.unfinishedCount
                                        }
                                        件
                                    </Text>

                                    {backgroundStageDiagnostic.latest && (
                                        <>
                                            <Text
                                                style={
                                                    styles.backgroundHeartbeatDetailText
                                                }
                                            >
                                                最新ステージ:{" "}
                                                {
                                                    backgroundStageDiagnostic
                                                        .latest.stage
                                                }
                                            </Text>

                                            <Text
                                                style={
                                                    styles.backgroundHeartbeatDetailText
                                                }
                                            >
                                                ステージ記録時刻:{" "}
                                                {new Date(
                                                    backgroundStageDiagnostic
                                                        .latest.stageAt,
                                                ).toLocaleString("ja-JP")}
                                            </Text>
                                        </>
                                    )}

                                    {backgroundStageDiagnostic.unfinished
                                        .slice(0, 5)
                                        .map((item) => (
                                            <View key={item.eventId}>
                                                <Text
                                                    style={
                                                        styles.backgroundHeartbeatDetailText
                                                    }
                                                >
                                                    未完了: {item.stage}
                                                </Text>

                                                <Text
                                                    style={
                                                        styles.backgroundHeartbeatDetailText
                                                    }
                                                >
                                                    開始時刻:{" "}
                                                    {new Date(
                                                        item.startedAt,
                                                    ).toLocaleString("ja-JP")}
                                                </Text>

                                                <Text
                                                    style={
                                                        styles.backgroundHeartbeatDetailText
                                                    }
                                                >
                                                    経過時間:{" "}
                                                    {Math.floor(
                                                        item.ageMs / 1000,
                                                    )}
                                                    秒
                                                </Text>
                                            </View>
                                        ))}
                                </View>
                            )}
                        </View>
                    )}
                    <View
                        ref={recordingMapTourRef}
                        collapsable={false}
                        style={styles.autoRecordMapButtonSpace}
                    >
                        <AppButton
                            title="地図で見る"
                            onPress={handleOpenRecordingMap}
                            disabled={!canOpenRecordingMap}
                        />
                    </View>

                    {startingRecording && (
                        <View style={styles.recordingStartingBox}>
                            <ActivityIndicator size="small" />

                            <View style={styles.recordingStartingTextBox}>
                                <Text style={styles.recordingStartingTitle}>
                                    自動記録を開始しています…
                                </Text>

                                <Text
                                    style={styles.recordingStartingDescription}
                                >
                                    バックグラウンド位置情報の準備を確認しています。
                                    この画面を開いたままお待ちください。
                                </Text>
                            </View>
                        </View>
                    )}
                    {isRecording ? (
                        <Pressable
                            style={({ pressed }) => [
                                styles.autoRecordStopButton,
                                pressed &&
                                    !stoppingRecording &&
                                    styles.buttonPressed,
                                stoppingRecording && styles.appButtonDisabled,
                            ]}
                            onPress={confirmStopRecording}
                            disabled={stoppingRecording}
                        >
                            <Text
                                style={[
                                    styles.autoRecordButtonText,
                                    styles.autoRecordStopButtonText,
                                ]}
                            >
                                {stoppingRecording
                                    ? "停止処理中..."
                                    : "自動記録停止"}
                            </Text>
                        </Pressable>
                    ) : (
                        <>
                            <View style={styles.monthlyActivityUsageBox}>
                                <Text style={styles.monthlyActivityUsageLabel}>
                                    今月のアクティビティ
                                </Text>

                                <Text style={styles.monthlyActivityUsageValue}>
                                    {currentMonthActivityCount === null
                                        ? "取得中..."
                                        : monthlyActivityLimit === null
                                          ? `${currentMonthActivityCount}件 / 上限なし`
                                          : `${currentMonthActivityCount}件 / ${monthlyActivityLimit}件`}
                                </Text>
                            </View>
                            <View
                                ref={autoRecordingTourRef}
                                collapsable={false}
                                style={styles.autoRecordingTourTarget}
                            >
                                <Pressable
                                    style={({ pressed }) => [
                                        styles.autoRecordStartButton,
                                        pressed &&
                                            hasLoadedSavedHomeSettings &&
                                            !startingRecording &&
                                            styles.autoRecordStartButtonPressed,
                                        (!hasLoadedSavedHomeSettings ||
                                            startingRecording ||
                                            checkingBackgroundLocationPermission ||
                                            !hasBackgroundLocationPermission) &&
                                            styles.appButtonDisabled,
                                    ]}
                                    onPress={handleStartRecording}
                                    disabled={
                                        !hasLoadedSavedHomeSettings ||
                                        startingRecording ||
                                        checkingBackgroundLocationPermission ||
                                        !hasBackgroundLocationPermission
                                    }
                                >
                                    <MaterialCommunityIcons
                                        name="play"
                                        size={50}
                                        color="#ffffff"
                                        style={styles.autoRecordPlayIcon}
                                    />

                                    <Text style={styles.autoRecordButtonText}>
                                        {!hasLoadedSavedHomeSettings
                                            ? "設定読込中"
                                            : startingRecording
                                              ? "開始中..."
                                              : selectedLiveShareUsers.length >
                                                  0
                                                ? "記録開始＋共有"
                                                : "自動記録開始"}
                                    </Text>
                                </Pressable>
                            </View>

                            {planLimitStatusMessage.length > 0 && (
                                <View style={styles.planLimitStatusBox}>
                                    <Text style={styles.planLimitStatusText}>
                                        {planLimitStatusMessage}
                                    </Text>
                                </View>
                            )}

                            {!checkingBackgroundLocationPermission &&
                                !hasBackgroundLocationPermission && (
                                    <View
                                        style={
                                            styles.locationPermissionWarningBox
                                        }
                                    >
                                        <Text
                                            style={styles.permissionWarningText}
                                        >
                                            自動記録を開始するには、位置情報を
                                            「常に許可」に設定してください。
                                            （設定画面で位置情報の権限を「常に許可」に変更してください）
                                        </Text>

                                        <Pressable
                                            style={({ pressed }) => [
                                                styles.locationPermissionSettingsButton,
                                                pressed &&
                                                    styles.locationPermissionSettingsButtonPressed,
                                            ]}
                                            onPress={() => {
                                                void handleOpenBackgroundLocationSettings();
                                            }}
                                        >
                                            <Text
                                                style={
                                                    styles.locationPermissionSettingsButtonText
                                                }
                                            >
                                                位置情報の設定を開く
                                            </Text>
                                        </Pressable>
                                    </View>
                                )}
                        </>
                    )}
                </View>

                <View style={styles.homeMenuSection}>
                    <Text style={styles.homeSectionTitle}>よく使う機能</Text>

                    <View style={styles.homeMenuGrid}>
                        <View
                            ref={activityHistoryTourRef}
                            collapsable={false}
                            style={styles.homeMenuItem}
                        >
                            <HomeMenuButton
                                title="アクティビティ履歴"
                                iconName="history"
                                onPress={() =>
                                    navigation.navigate("LocationLog")
                                }
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="カレンダー"
                                iconName="calendar-month-outline"
                                iconColor="#4f9cf9"
                                onPress={() =>
                                    navigation.navigate("ActivityCalendar")
                                }
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="分析"
                                iconName="chart-areaspline"
                                iconColor="#0e9384"
                                onPress={() =>
                                    navigation.navigate("ActivityAnalytics")
                                }
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="ランキング"
                                iconName="trophy-outline"
                                iconColor="#f5aa24"
                                onPress={() =>
                                    navigation.navigate("ActivityRanking")
                                }
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="共有中の現在地"
                                iconName="map-marker-account-outline"
                                iconColor="#12b8aa"
                                onPress={handleOpenSharedLiveLocationMap}
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="共有グループ"
                                iconName="account-group-outline"
                                iconColor="#8067c9"
                                onPress={() =>
                                    navigation.navigate("ShareGroupManagement")
                                }
                                disabled={startingRecording}
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="プロフィール"
                                iconName="account-circle-outline"
                                iconColor="#4b6f8f"
                                onPress={() => navigation.navigate("Profile")}
                            />
                        </View>

                        <View style={styles.homeMenuItem}>
                            <HomeMenuButton
                                title="アプリ情報"
                                iconName="information-outline"
                                iconColor="#607d8b"
                                onPress={() => navigation.navigate("AppInfo")}
                            />
                        </View>
                    </View>
                </View>

                {isAdmin && (
                    <View style={styles.buttonSpace}>
                        <AppButton
                            title="ユーザー別インストールバージョン一覧"
                            onPress={() => navigation.navigate("AdminUserAppVersions")}
                            backgroundColor="#27445c"
                        />
                        <AppButton
                            title="LocationLog CSVインポート"
                            onPress={() =>
                                navigation.navigate("AdminLocationLogImport")
                            }
                            disabled={isRecording}
                            backgroundColor="#27445c"
                        />
                        {isAdminQueueEvidenceEnabled() && (
                            <AppButton
                                title="未送信データの比較用診断を出力"
                                onPress={() => { void handleExportAdminQueueEvidence(); }}
                                disabled={isRecording || exportingHeadlessDiagnostic}
                                backgroundColor="#27445c"
                            />
                        )}
                        <AppButton
                            title="SQLite skip理由を確認"
                            onPress={handleDebugSQLiteSkipReasons}
                            backgroundColor="#27445c"
                        />
                        {__DEV__ && (
                            <AppButton
                                title="SQLite状態管理テスト"
                                onPress={() => {
                                    void handleTestBackgroundRecordingStateStore();
                                }}
                                disabled={
                                    isRecording ||
                                    startingRecording ||
                                    stoppingRecording
                                }
                                backgroundColor="#27445c"
                            />
                        )}
                        <AppButton
                            title={
                                exportingHeadlessDiagnostic
                                    ? "Headless診断ログを出力中..."
                                    : "Headless診断ログを出力"
                            }
                            onPress={() => {
                                void handleExportHeadlessDiagnostic();
                            }}
                            disabled={
                                exportingHeadlessDiagnostic ||
                                isRecording ||
                                startingRecording ||
                                stoppingRecording
                            }
                            backgroundColor="#27445c"
                        />
                        <AppButton
                            title={
                                backfillingSessions
                                    ? backfillProgressText
                                    : "過去ログからアクティビティ履歴を作成"
                            }
                            onPress={handleBackfillRecordingSessions}
                            disabled={backfillingSessions || isRecording}
                            backgroundColor="#27445c"
                        />

                        <AppButton
                            title={
                                reclassifyingAutoSessions
                                    ? autoReclassificationProgressText
                                    : "AUTO区分を再評価"
                            }
                            onPress={handleReclassifyAutoActivitySessions}
                            disabled={
                                reclassifyingAutoSessions ||
                                backfillingSessions ||
                                isRecording
                            }
                            backgroundColor="#27445c"
                        />

                        {reclassifyingAutoSessions &&
                            autoReclassificationProgress && (
                                <View style={styles.backfillProgressContainer}>
                                    <ActivityIndicator size="small" />

                                    <Text style={styles.backfillProgressText}>
                                        {autoReclassificationProgressText}
                                    </Text>

                                    {autoReclassificationProgress.phase ===
                                        "reclassifyingSessions" &&
                                        autoReclassificationProgress.totalSessionCount >
                                            0 && (
                                            <>
                                                <View
                                                    style={
                                                        styles.backfillProgressTrack
                                                    }
                                                >
                                                    <View
                                                        style={[
                                                            styles.backfillProgressBar,
                                                            {
                                                                width: `${Math.min(
                                                                    100,
                                                                    Math.max(
                                                                        0,
                                                                        (autoReclassificationProgress.processedSessionCount /
                                                                            autoReclassificationProgress.totalSessionCount) *
                                                                            100,
                                                                    ),
                                                                )}%`,
                                                            },
                                                        ]}
                                                    />
                                                </View>

                                                <Text
                                                    style={
                                                        styles.backfillProgressDetail
                                                    }
                                                >
                                                    区分変更:{" "}
                                                    {
                                                        autoReclassificationProgress.changedSessionCount
                                                    }
                                                    件　変更なし:{" "}
                                                    {
                                                        autoReclassificationProgress.unchangedSessionCount
                                                    }
                                                    件
                                                </Text>

                                                <Text
                                                    style={
                                                        styles.backfillProgressDetail
                                                    }
                                                >
                                                    LocationLog更新:{" "}
                                                    {autoReclassificationProgress.updatedLocationLogCount.toLocaleString()}
                                                    件
                                                </Text>

                                                <Text
                                                    style={
                                                        styles.backfillProgressDetail
                                                    }
                                                >
                                                    LocationLog更新省略:{" "}
                                                    {autoReclassificationProgress.skippedUnchangedLocationLogCount.toLocaleString()}
                                                    件
                                                </Text>

                                                <Text
                                                    style={
                                                        styles.backfillProgressDetail
                                                    }
                                                >
                                                    失敗:{" "}
                                                    {
                                                        autoReclassificationProgress.failedCount
                                                    }
                                                    件
                                                </Text>

                                                {autoReclassificationProgress.currentRecordingSessionName && (
                                                    <Text
                                                        style={
                                                            styles.backfillProgressDetail
                                                        }
                                                    >
                                                        処理中:{" "}
                                                        {
                                                            autoReclassificationProgress.currentRecordingSessionName
                                                        }
                                                    </Text>
                                                )}
                                            </>
                                        )}
                                </View>
                            )}

                        {backfillingSessions && backfillProgress && (
                            <View style={styles.backfillProgressContainer}>
                                <ActivityIndicator size="small" />

                                <Text style={styles.backfillProgressText}>
                                    {backfillProgressText}
                                </Text>

                                {backfillProgress.phase ===
                                    "processingSessions" &&
                                    backfillProgress.totalSessionCount > 0 && (
                                        <>
                                            <View
                                                style={
                                                    styles.backfillProgressTrack
                                                }
                                            >
                                                <View
                                                    style={[
                                                        styles.backfillProgressBar,
                                                        {
                                                            width: `${Math.min(
                                                                100,
                                                                Math.max(
                                                                    0,
                                                                    (backfillProgress.processedSessionCount /
                                                                        backfillProgress.totalSessionCount) *
                                                                        100,
                                                                ),
                                                            )}%`,
                                                        },
                                                    ]}
                                                />
                                            </View>

                                            <Text
                                                style={
                                                    styles.backfillProgressDetail
                                                }
                                            >
                                                成功:{" "}
                                                {
                                                    backfillProgress.createdOrUpdatedCount
                                                }
                                                件　失敗:{" "}
                                                {backfillProgress.failedCount}件
                                            </Text>
                                        </>
                                    )}
                            </View>
                        )}
                    </View>
                )}
                <View style={styles.signOutButtonSpace}>
                    <Pressable
                        style={({ pressed }) => [
                            styles.signOutButton,
                            pressed && styles.appButtonPressed,
                        ]}
                        onPress={handleSignOut}
                    >
                        <Text style={styles.signOutButtonText}>
                            サインアウト
                        </Text>
                    </Pressable>
                </View>
                <Modal
                    visible={sessionNameModalVisible}
                    transparent
                    animationType="fade"
                    onRequestClose={handleSessionNameRequestClose}
                >
                    <KeyboardAvoidingView
                        style={styles.modalOverlay}
                        behavior={Platform.OS === "ios" ? "padding" : "height"}
                    >
                        <View style={styles.modalContent}>
                            <Text style={styles.modalTitle}>
                                {discardRequested ? "アクティビティの破棄" : "アクティビティ名を入力"}
                            </Text>

                            <Text style={styles.modalDescription}>
                                {discardRequested ? "未完了の破棄処理を再開できます。" : "この自動記録アクティビティの名前を入力してください。"}
                            </Text>

                            {isAdmin && isAdminQueueEvidenceEnabled() && !discardRequested && (
                                <View>
                                    <AppButton
                                        title="未送信データの比較用診断を出力"
                                        onPress={() => { void handleExportAdminQueueEvidence(); }}
                                        disabled={savingSessionName || exportingHeadlessDiagnostic}
                                    />
                                    <AppButton
                                        title="比較採取後に送信保留を解除して再送"
                                        onPress={() => Alert.alert("送信保留を解除", "上書き後の診断を保存しましたか？", [
                                            { text: "キャンセル", style: "cancel" },
                                            { text: "解除して再送", onPress: () => { void handleReplayAdminQueueEvidence(); } },
                                        ])}
                                        disabled={savingSessionName || exportingHeadlessDiagnostic}
                                    />
                                </View>
                            )}

                            <TextInput
                                style={styles.sessionNameModalInput}
                                value={sessionNameInput}
                                onChangeText={setSessionNameInput}
                                placeholder="例：朝の散歩"
                                editable={!savingSessionName && !discardRequested}
                                autoFocus={Platform.OS === "ios"}
                            />

                            <View style={styles.modalButtonRow}>
                                <Pressable
                                    style={[
                                        styles.modalSecondaryButton,
                                        savingSessionName &&
                                            styles.appButtonDisabled,
                                    ]}
                                    disabled={savingSessionName || discardRequested}
                                    onPress={() => {
                                        Keyboard.dismiss();
                                        void saveSessionName("");
                                    }}
                                >
                                    <Text
                                        style={styles.modalSecondaryButtonText}
                                    >
                                        名前なしで保存
                                    </Text>
                                </Pressable>

                                <Pressable
                                    style={[
                                        styles.modalSecondaryButton,
                                        savingSessionName &&
                                            styles.appButtonDisabled,
                                    ]}
                                    disabled={savingSessionName}
                                    onPress={handleDiscardSession}
                                >
                                    <Text
                                        style={styles.modalSecondaryButtonText}
                                    >
                                        {discardRequested ? (savingSessionName ? "破棄中..." : "破棄を再開") : "保存しない"}
                                    </Text>
                                </Pressable>

                                <Pressable
                                    style={[
                                        styles.modalPrimaryButton,
                                        savingSessionName &&
                                            styles.appButtonDisabled,
                                    ]}
                                    disabled={savingSessionName || discardRequested}
                                    onPress={() => {
                                        Keyboard.dismiss();
                                        void saveSessionName(sessionNameInput);
                                    }}
                                >
                                    <Text style={styles.modalPrimaryButtonText}>
                                        {savingSessionName
                                            ? "保存中..."
                                            : "保存"}
                                    </Text>
                                </Pressable>
                            </View>
                            {savingSessionName && !discardRequested && (
                                <View style={styles.sessionNameSaveStatus}>
                                    <ActivityIndicator />
                                    <Text accessibilityLiveRegion="polite">
                                        記録を保存しています。地点が多い場合は時間がかかります。
                                    </Text>
                                </View>
                            )}
                            {saveRequested && !savingSessionName && (
                                <Text style={styles.modalDescription}>保存結果を確認できていません。今閉じる場合は、ホームの「保留中の記録を開く」から確認できます。</Text>
                            )}
                            {__DEV__ && saveRequested && !discardRequested && (
                                <AppButton
                                    title="保存状態の診断を出力"
                                    onPress={() => { void handleExportSaveStateDiagnostic(); }}
                                    disabled={savingSessionName || exportingHeadlessDiagnostic}
                                />
                            )}
                            {!savingSessionName && (
                                <AppButton title="記録を保留して閉じる" onPress={deferSessionName} />
                            )}
                        </View>
                    </KeyboardAvoidingView>
                </Modal>
                <Modal
                    visible={liveShareModalVisible}
                    transparent
                    animationType="fade"
                    onRequestClose={() => {
                        setDraftLiveShareUsers(selectedLiveShareUsers);
                        setLiveShareModalVisible(false);
                    }}
                >
                    <View style={styles.modalOverlay}>
                        <View style={styles.modalContent}>
                            <Text style={styles.modalTitle}>
                                リアルタイム共有先を選択
                            </Text>

                            <Text style={styles.modalDescription}>
                                現在地をリアルタイム共有するユーザーを選択してください。
                                自動記録中でなくても共有できます。
                            </Text>

                            <TextInput
                                style={styles.liveShareSearchInput}
                                value={liveShareSearchText}
                                onChangeText={setLiveShareSearchText}
                                placeholder="ユーザー名またはメールで絞り込み"
                                autoCapitalize="none"
                                autoCorrect={false}
                            />

                            <ScrollView
                                style={styles.liveShareUserList}
                                contentContainerStyle={
                                    styles.liveShareUserListContent
                                }
                                keyboardShouldPersistTaps="handled"
                            >
                                {loadingLiveShareUsers ? (
                                    <ActivityIndicator
                                        style={{ marginVertical: 20 }}
                                    />
                                ) : filteredLiveShareUsers.length === 0 ? (
                                    <Text style={styles.liveShareEmptyText}>
                                        共有できるグループメンバーがいません。
                                        {"\n"}
                                        「共有グループを管理」からグループを作成するか、
                                        招待コードでグループに参加してください。
                                    </Text>
                                ) : (
                                    filteredLiveShareUsers.map((user) => {
                                        const selected =
                                            draftLiveShareUsers.some(
                                                (selectedUser) =>
                                                    selectedUser.id === user.id,
                                            );

                                        const iconUrl =
                                            liveShareUserIconUrls[user.id];

                                        return (
                                            <Pressable
                                                key={user.id}
                                                style={[
                                                    styles.liveShareUserItem,
                                                    selected &&
                                                        styles.liveShareUserItemSelected,
                                                ]}
                                                onPress={() =>
                                                    toggleLiveShareUser(user)
                                                }
                                            >
                                                <View
                                                    style={
                                                        styles.liveShareUserItemContent
                                                    }
                                                >
                                                    {iconUrl ? (
                                                        <Image
                                                            source={{
                                                                uri: iconUrl,
                                                            }}
                                                            style={
                                                                styles.liveShareUserListIcon
                                                            }
                                                            resizeMode="cover"
                                                        />
                                                    ) : (
                                                        <View
                                                            style={
                                                                styles.liveShareUserListIconPlaceholder
                                                            }
                                                        >
                                                            <Text
                                                                style={
                                                                    styles.liveShareUserListIconPlaceholderText
                                                                }
                                                            >
                                                                {getLiveShareUserInitial(
                                                                    user,
                                                                )}
                                                            </Text>
                                                        </View>
                                                    )}

                                                    <View
                                                        style={
                                                            styles.liveShareUserTextContainer
                                                        }
                                                    >
                                                        <Text
                                                            style={
                                                                styles.liveShareUserName
                                                            }
                                                        >
                                                            {user.displayName ||
                                                                "名前未設定"}
                                                        </Text>

                                                        <Text
                                                            style={
                                                                styles.liveShareUserEmail
                                                            }
                                                        >
                                                            {user.email ||
                                                                "メールなし"}
                                                        </Text>
                                                    </View>
                                                </View>
                                            </Pressable>
                                        );
                                    })
                                )}
                            </ScrollView>

                            <View style={styles.modalButtonRow}>
                                <Pressable
                                    style={styles.modalSecondaryButton}
                                    onPress={() => {
                                        setDraftLiveShareUsers(
                                            selectedLiveShareUsers,
                                        );
                                        setLiveShareModalVisible(false);
                                    }}
                                >
                                    <Text
                                        style={styles.modalSecondaryButtonText}
                                    >
                                        キャンセル
                                    </Text>
                                </Pressable>

                                <Pressable
                                    style={[
                                        styles.modalPrimaryButton,
                                        savingLiveShare &&
                                            styles.appButtonDisabled,
                                    ]}
                                    disabled={
                                        savingLiveShare || loadingLiveShareUsers
                                    }
                                    onPress={() => {
                                        void handleSaveLiveShareUsers();
                                    }}
                                >
                                    <Text style={styles.modalPrimaryButtonText}>
                                        {savingLiveShare ? "保存中..." : "保存"}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>
                    </View>
                </Modal>
            </ScrollView>
        </KeyboardAvoidingView>
    );
}

function formatDateTime(value: string) {
    const date = new Date(value);

    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");

    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

function getLiveShareUserInitial(user: UserProfileItem): string {
    const source = user.displayName?.trim() || user.email?.trim() || "?";

    return source.slice(0, 1).toUpperCase();
}

function formatElapsedTime(totalSeconds: number) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const hh = String(hours).padStart(2, "0");
    const mm = String(minutes).padStart(2, "0");
    const ss = String(seconds).padStart(2, "0");

    return `${hh}:${mm}:${ss}`;
}

function AppButton({
    title,
    onPress,
    disabled = false,
    backgroundColor,
}: AppButtonProps) {
    return (
        <Pressable
            style={({ pressed }) => [
                styles.appButton,
                backgroundColor ? { backgroundColor } : null,
                pressed && !disabled && styles.appButtonPressed,
                disabled && styles.appButtonDisabled,
            ]}
            onPress={onPress}
            disabled={disabled}
        >
            <Text style={styles.appButtonText}>{title}</Text>
        </Pressable>
    );
}

type HomeMenuButtonProps = {
    title: string;
    iconName: MaterialCommunityIconName;
    onPress: () => void;
    disabled?: boolean;
    iconColor?: string;
};

function HomeMenuButton({
    title,
    iconName,
    onPress,
    disabled = false,
    iconColor = "#12b8aa",
}: HomeMenuButtonProps) {
    return (
        <Pressable
            style={({ pressed }) => [
                styles.homeMenuButton,
                pressed && !disabled && styles.homeMenuButtonPressed,
                disabled && styles.appButtonDisabled,
            ]}
            onPress={onPress}
            disabled={disabled}
        >
            <View style={styles.homeMenuIconCircle}>
                <MaterialCommunityIcons
                    name={iconName}
                    size={30}
                    color={iconColor}
                />
            </View>

            <Text style={styles.homeMenuButtonText} numberOfLines={2}>
                {title}
            </Text>
        </Pressable>
    );
}

const styles = StyleSheet.create({
    keyboardAvoiding: {
        flex: 1,
        backgroundColor: "#f3f6f8",
    },

    container: {
        paddingBottom: 40,
        gap: 14,
        backgroundColor: "#f3f6f8",
    },

    pendingDiscardBox: {
        marginHorizontal: 16,
        padding: 16,
        gap: 12,
        borderRadius: 12,
        backgroundColor: "#fff3d6",
    },

    homeHeader: {
        minHeight: 76,
        paddingHorizontal: 18,
        paddingVertical: 14,

        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",

        backgroundColor: "#06395f",
    },

    homeHeaderBrand: {
        flexDirection: "row",
        alignItems: "center",
        gap: 9,
    },

    homeHeaderTitle: {
        color: "#ffffff",
        fontSize: 22,
        fontWeight: "700",
    },

    homeHeaderUser: {
        maxWidth: "48%",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "flex-end",
        gap: 8,
    },

    homeHeaderUserPressed: {
        opacity: 0.75,
    },

    homeHeaderUserName: {
        flexShrink: 1,
        color: "#ffffff",
        fontSize: 13,
        fontWeight: "600",
    },

    homeHeaderUserIcon: {
        width: 38,
        height: 38,
        borderRadius: 19,
        borderWidth: 2,
        borderColor: "#ffffff",
    },

    homeHeaderUserIconPlaceholder: {
        width: 38,
        height: 38,
        borderRadius: 19,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#ffffff",
    },

    homeHeaderUserIconPlaceholderText: {
        color: "#06395f",
        fontSize: 16,
        fontWeight: "700",
    },

    homeMenuSection: {
        marginHorizontal: 16,
        marginTop: 2,
    },

    homeSectionTitle: {
        marginBottom: 10,
        color: "#06395f",
        fontSize: 17,
        fontWeight: "700",
    },

    homeMenuGrid: {
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 12,
    },

    homeMenuItem: {
        width: "48%",
    },

    homeMenuButton: {
        minHeight: 112,
        paddingVertical: 14,
        paddingHorizontal: 8,

        alignItems: "center",
        justifyContent: "center",

        borderRadius: 14,
        borderWidth: 1,
        borderColor: "#dce4e9",

        backgroundColor: "#ffffff",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 2,
        },
        shadowOpacity: 0.08,
        shadowRadius: 5,

        elevation: 2,
    },

    homeMenuButtonPressed: {
        opacity: 0.72,
        transform: [{ scale: 0.98 }],
    },

    homeMenuIconCircle: {
        width: 54,
        height: 54,
        borderRadius: 27,

        alignItems: "center",
        justifyContent: "center",

        backgroundColor: "#f1f7f8",
    },

    homeMenuButtonText: {
        marginTop: 9,
        color: "#06395f",
        fontSize: 13,
        lineHeight: 18,
        fontWeight: "700",
        textAlign: "center",
    },

    autoRecordBox: {
        marginTop: 16,
        marginHorizontal: 16,

        padding: 18,

        borderWidth: 1,
        borderColor: "#dce4e9",
        borderRadius: 16,

        backgroundColor: "#ffffff",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 3,
        },
        shadowOpacity: 0.08,
        shadowRadius: 7,

        elevation: 3,
    },

    autoRecordTitle: {
        color: "#06395f",
        fontSize: 18,
        fontWeight: "700",
    },

    autoRecordStartButton: {
        width: 148,
        height: 148,
        borderRadius: 74,

        alignSelf: "center",

        alignItems: "center",
        justifyContent: "center",

        backgroundColor: "#12b8aa",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 4,
        },
        shadowOpacity: 0.16,
        shadowRadius: 7,

        elevation: 5,
    },

    autoRecordStartButtonPressed: {
        transform: [{ translateY: 3 }],
        opacity: 0.92,

        shadowOffset: {
            width: 0,
            height: 1,
        },
        shadowOpacity: 0.12,
        shadowRadius: 3,

        elevation: 2,
    },

    autoRecordStopButton: {
        marginTop: 14,

        minHeight: 48,

        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 7,

        backgroundColor: "#c84f4f",
        borderRadius: 10,
    },

    autoRecordButtonText: {
        marginTop: 6,
        color: "#ffffff",
        fontSize: 17,
        fontWeight: "700",
        textAlign: "center",
    },

    autoRecordStopButtonText: {
        marginTop: 0,
        lineHeight: 20,
        textAlign: "center",
        textAlignVertical: "center",
        includeFontPadding: false,
    },
    autoRecordPlayIcon: {
        marginTop: 0,
    },

    buttonSpace: {
        marginTop: 4,
    },
    appButton: {
        backgroundColor: "#4b6f8f",
        borderRadius: 8,
        paddingVertical: 8,
        paddingHorizontal: 16,
        alignItems: "center",
        justifyContent: "center",
        marginTop: 10,
    },
    appButtonPressed: {
        opacity: 0.75,
    },
    appButtonDisabled: {
        opacity: 0.5,
    },
    appButtonText: {
        color: "#fff",
        fontSize: 16,
        fontWeight: "bold",
    },
    autoRecordStatus: {
        fontSize: 13,
        color: "#555",
        marginBottom: 6,
    },
    recordingStartingBox: {
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        marginTop: 10,
        marginBottom: 4,
        paddingVertical: 12,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    recordingStartingTextBox: {
        flex: 1,
    },
    recordingStartingTitle: {
        fontSize: 15,
        fontWeight: "bold",
        color: "#2f4f66",
    },
    recordingStartingDescription: {
        marginTop: 3,
        fontSize: 12,
        lineHeight: 18,
        color: "#666",
    },
    buttonPressed: {
        opacity: 0.9,
        transform: [{ translateY: 2 }],
    },
    settingBlock: {
        marginTop: 12,
    },
    settingTitle: {
        fontSize: 13,
        fontWeight: "bold",
        color: "#444",
        marginBottom: 6,
    },
    optionRow: {
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
    },
    optionButton: {
        paddingVertical: 7,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: "#4b6f8f",
        backgroundColor: "#fff",
    },
    optionButtonSelected: {
        backgroundColor: "#4b6f8f",
    },
    optionButtonDisabled: {
        opacity: 0.5,
    },
    optionButtonPremiumLocked: {
        opacity: 0.55,
        borderStyle: "dashed",
    },

    optionButtonTextPremiumLocked: {
        opacity: 0.75,
    },
    optionButtonText: {
        color: "#4b6f8f",
        fontSize: 13,
        fontWeight: "bold",
    },
    optionButtonTextSelected: {
        color: "#fff",
    },
    recordingStatusArea: {
        alignItems: "flex-end",
    },
    recordingBadge: {
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderRadius: 999,
        backgroundColor: "#ffecec",
        borderWidth: 1,
        borderColor: "#d9534f",
    },
    recordingDot: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: "#d9534f",
        marginRight: 6,
    },
    recordingBadgeText: {
        color: "#d9534f",
        fontSize: 13,
        fontWeight: "bold",
    },
    stoppedBadge: {
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 5,
        paddingHorizontal: 10,
        borderRadius: 999,
        backgroundColor: "#f0f0f0",
        borderWidth: 1,
        borderColor: "#ccc",
    },
    stoppedDot: {
        width: 10,
        height: 10,
        borderRadius: 5,
        backgroundColor: "#999",
        marginRight: 6,
    },
    stoppedBadgeText: {
        color: "#666",
        fontSize: 13,
        fontWeight: "bold",
    },
    autoRecordHeader: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        marginBottom: 8,
    },
    recordingTimeBox: {
        marginTop: 4,
        marginBottom: 6,
    },
    modalOverlay: {
        flex: 1,
        backgroundColor: "rgba(0,0,0,0.35)",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
    },
    modalContent: {
        width: "100%",
        borderRadius: 14,
        borderWidth: 1,
        borderColor: "#dfe7ea",
        padding: 18,
        backgroundColor: "#fff",
    },
    modalTitle: {
        color: "#203f4f",
        fontSize: 18,
        fontWeight: "bold",
        marginBottom: 8,
    },
    modalDescription: {
        fontSize: 13,
        color: "#555",
        marginBottom: 12,
    },
    sessionNameSaveStatus: {
        marginTop: 12,
        alignItems: "center",
        gap: 8,
    },
    sessionNameModalInput: {
        height: 44,
        borderWidth: 1,
        borderColor: "#ccc",
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 0,
        fontSize: 16,
        backgroundColor: "#fff",
    },
    modalButtonRow: {
        flexDirection: "row",
        gap: 8,
        marginTop: 16,
    },
    modalPrimaryButton: {
        flex: 1,
        backgroundColor: "#4b6f8f",
        borderRadius: 8,
        paddingVertical: 10,
        alignItems: "center",
        justifyContent: "center",
    },
    modalPrimaryButtonText: {
        color: "#fff",
        fontSize: 14,
        fontWeight: "bold",
        textAlign: "center",
    },
    modalSecondaryButton: {
        flex: 1,
        backgroundColor: "#e6edf3",
        borderRadius: 8,
        paddingVertical: 10,
        alignItems: "center",
        justifyContent: "center",
    },
    modalSecondaryButtonText: {
        color: "#2f4f66",
        fontSize: 14,
        fontWeight: "bold",
        textAlign: "center",
    },
    signOutButton: {
        backgroundColor: "#e6edf3",
        borderRadius: 8,
        paddingVertical: 8,
        paddingHorizontal: 16,
        alignItems: "center",
        justifyContent: "center",
        marginTop: 10,
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    signOutButtonText: {
        color: "#2f4f66",
        fontSize: 16,
        fontWeight: "bold",
    },
    signOutButtonSpace: {
        marginTop: 12,
        marginBottom: 36,
    },
    userInfoBox: {
        marginBottom: 12,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
    },
    userInfoLabel: {
        fontSize: 14,
        color: "#4b6f8f",
        fontWeight: "bold",
    },
    userInfoName: {
        fontSize: 16,
        fontWeight: "bold",
        color: "#2f4f66",
    },
    liveShareSelectButton: {
        marginTop: 8,
        minHeight: 44,
        borderWidth: 1,
        borderColor: "#c8d6e0",
        borderRadius: 8,
        paddingHorizontal: 12,
        justifyContent: "center",
        backgroundColor: "#fff",
    },
    liveShareSelectButtonText: {
        fontSize: 15,
        color: "#2f4f66",
        fontWeight: "bold",
    },
    liveShareSelectedEmail: {
        marginTop: 4,
        fontSize: 12,
        color: "#666",
    },
    liveShareClearButton: {
        marginTop: 8,
        alignSelf: "flex-start",
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    liveShareClearButtonText: {
        color: "#2f4f66",
        fontSize: 12,
        fontWeight: "bold",
    },
    liveShareSearchInput: {
        height: 44,
        borderWidth: 1,
        borderColor: "#ccc",
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 0,
        fontSize: 16,
        backgroundColor: "#fff",
        marginBottom: 10,
    },
    liveShareUserList: {
        marginTop: 8,
        minHeight: 160,
        maxHeight: 260,
        borderWidth: 1,
        borderColor: "#c8d6e0",
        borderRadius: 8,
        backgroundColor: "#f9fbfd",
    },
    liveShareUserListContent: {
        padding: 8,
    },
    liveShareEmptyText: {
        textAlign: "center",
        color: "#777",
        paddingVertical: 20,
        lineHeight: 20,
    },
    liveShareUserItem: {
        padding: 10,
        borderWidth: 1,
        borderColor: "#ddd",
        borderRadius: 8,
        marginBottom: 8,
        backgroundColor: "#fff",
    },
    liveShareUserItemSelected: {
        borderColor: "#4b6f8f",
        backgroundColor: "#eef3f7",
    },
    liveShareUserName: {
        fontSize: 15,
        fontWeight: "bold",
        color: "#333",
    },
    liveShareUserEmail: {
        marginTop: 2,
        fontSize: 12,
        color: "#666",
    },
    liveShareStatusActiveBox: {
        marginTop: 10,
        padding: 10,
        borderRadius: 8,
        backgroundColor: "#ffecec",
        borderWidth: 1,
        borderColor: "#d9534f",
    },
    liveShareStatusActiveText: {
        color: "#d9534f",
        fontSize: 13,
        fontWeight: "bold",
    },
    liveShareStatusStoppedBox: {
        marginTop: 10,
        padding: 10,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    liveShareStatusStoppedText: {
        color: "#2f4f66",
        fontSize: 13,
        fontWeight: "bold",
    },
    userIcon: {
        width: 36,
        height: 36,
        borderRadius: 18,
        backgroundColor: "#e6edf3",
    },
    userIconPlaceholder: {
        width: 36,
        height: 36,
        borderRadius: 18,
        backgroundColor: "#dbe7f0",
        alignItems: "center",
        justifyContent: "center",
    },
    userIconPlaceholderText: {
        color: "#2f4f66",
        fontSize: 16,
        fontWeight: "bold",
    },
    backgroundHeartbeatBox: {
        marginTop: 12,
        padding: 12,
        borderWidth: 1,
        borderColor: "#c8d6e0",
        borderRadius: 8,
        backgroundColor: "#f9fbfd",
    },

    backgroundHeartbeatTitle: {
        color: "#333",
        fontSize: 14,
        fontWeight: "bold",
    },

    backgroundHeartbeatButton: {
        marginTop: 8,
        minHeight: 40,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#4b6f8f",
        paddingHorizontal: 12,
        paddingVertical: 8,
    },

    backgroundHeartbeatButtonText: {
        color: "#fff",
        fontSize: 14,
        fontWeight: "bold",
    },

    backgroundHeartbeatResult: {
        marginTop: 10,
        padding: 10,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
    },

    backgroundHeartbeatStatusText: {
        color: "#2f4f66",
        fontSize: 13,
        fontWeight: "bold",
    },

    backgroundHeartbeatDetailText: {
        marginTop: 4,
        color: "#444",
        fontSize: 12,
        lineHeight: 18,
    },

    backgroundHeartbeatCheckedText: {
        marginTop: 8,
        color: "#777",
        fontSize: 11,
    },

    autoRecordMapButtonSpace: {
        marginTop: 10,
        marginBottom: 24,
    },

    stoppingRecordingBox: {
        marginTop: 8,
        padding: 10,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },

    stoppingRecordingText: {
        color: "#2f4f66",
        fontSize: 13,
        fontWeight: "bold",
    },
    liveShareBox: {
        marginHorizontal: 16,
        padding: 16,

        borderWidth: 1,
        borderColor: "#dce4e9",
        borderRadius: 16,

        backgroundColor: "#ffffff",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 2,
        },
        shadowOpacity: 0.06,
        shadowRadius: 5,

        elevation: 2,
    },

    liveShareTitle: {
        color: "#06395f",
        fontSize: 17,
        fontWeight: "700",
        marginBottom: 10,
    },

    liveShareSelectedUserName: {
        marginTop: 8,
        fontSize: 13,
        color: "#555",
        lineHeight: 19,
    },
    liveShareUserIconRow: {
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 12,
        marginTop: 10,
    },

    liveShareUserIconItem: {
        width: 64,
        alignItems: "center",
    },

    liveShareUserIcon: {
        width: 48,
        height: 48,
        borderRadius: 24,
        backgroundColor: "#e6edf3",
    },

    liveShareUserIconPlaceholder: {
        width: 48,
        height: 48,
        borderRadius: 24,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#dbe7f0",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },

    liveShareUserIconPlaceholderText: {
        color: "#2f4f66",
        fontSize: 18,
        fontWeight: "bold",
    },

    liveShareUserIconName: {
        width: 64,
        marginTop: 4,
        color: "#555",
        fontSize: 11,
        textAlign: "center",
    },

    backfillProgressContainer: {
        marginTop: 10,
        alignItems: "center",
    },

    backfillProgressText: {
        marginTop: 8,
        fontSize: 14,
        fontWeight: "600",
        color: "#27445c",
        textAlign: "center",
    },

    backfillProgressTrack: {
        width: "100%",
        height: 8,
        marginTop: 10,
        overflow: "hidden",
        borderRadius: 4,
        backgroundColor: "#d9e1e8",
    },

    backfillProgressBar: {
        height: "100%",
        borderRadius: 4,
        backgroundColor: "#27445c",
    },

    backfillProgressDetail: {
        marginTop: 6,
        fontSize: 12,
        color: "#5f6f7c",
        textAlign: "center",
    },

    liveShareGroupManageButton: {
        borderWidth: 1,
        borderColor: "#4b6f8f",
        borderRadius: 8,
        paddingVertical: 8,
        paddingHorizontal: 12,
        alignItems: "center",
        backgroundColor: "#fff",
    },

    liveShareGroupManageButtonText: {
        color: "#4b6f8f",
        fontSize: 14,
        fontWeight: "bold",
    },

    liveShareUserItemContent: {
        flexDirection: "row",
        alignItems: "center",
    },

    liveShareUserListIcon: {
        width: 44,
        height: 44,
        borderRadius: 22,
        marginRight: 12,
        backgroundColor: "#e6edf3",
    },

    liveShareUserListIconPlaceholder: {
        width: 44,
        height: 44,
        borderRadius: 22,
        marginRight: 12,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "#e6edf3",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },

    liveShareUserListIconPlaceholderText: {
        fontSize: 16,
        fontWeight: "bold",
        color: "#4b6f8f",
    },

    liveShareUserTextContainer: {
        flex: 1,
    },

    planLimitStatusBox: {
        marginTop: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        backgroundColor: "#fff4e5",
        borderWidth: 1,
        borderColor: "#f0b35a",
    },

    planLimitStatusText: {
        fontSize: 14,
        lineHeight: 20,
        color: "#8a4b08",
        fontWeight: "600",
        textAlign: "center",
    },

    monthlyActivityUsageBox: {
        marginBottom: 10,
        paddingVertical: 10,
        paddingHorizontal: 14,
        borderWidth: 1,
        borderColor: "#d9e0e6",
        borderRadius: 8,
        backgroundColor: "#f7f9fb",
    },

    monthlyActivityUsageLabel: {
        fontSize: 13,
        color: "#666",
        marginBottom: 4,
    },

    monthlyActivityUsageValue: {
        fontSize: 17,
        fontWeight: "bold",
        color: "#333",
    },

    staleLiveSharingBox: {
        marginTop: 10,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: "#d7a84a",
        backgroundColor: "#fff8e8",
    },

    staleLiveSharingText: {
        color: "#6b5520",
        fontSize: 12,
        lineHeight: 18,
        marginBottom: 8,
    },

    autoRecordingTourTarget: {
        width: "100%",
        marginTop: 10,
    },

    locationPermissionWarningBox: {
        marginTop: 12,
        padding: 14,

        borderRadius: 10,
        borderWidth: 1,
        borderColor: "#e2b24c",

        backgroundColor: "#fff8df",
    },

    permissionWarningText: {
        color: "#8a5a00",
        fontSize: 13,
        lineHeight: 19,
        textAlign: "center",
    },

    locationPermissionSettingsButton: {
        marginTop: 10,
        alignSelf: "center",

        paddingHorizontal: 18,
        paddingVertical: 9,

        borderRadius: 18,
        backgroundColor: "#06395f",
    },

    locationPermissionSettingsButtonPressed: {
        opacity: 0.75,
    },

    locationPermissionSettingsButtonText: {
        color: "#ffffff",
        fontSize: 13,
        fontWeight: "700",
    },

    appUpdateCard: {
        marginHorizontal: 16,
        marginTop: 12,
        marginBottom: 4,
        padding: 16,

        borderWidth: 1,
        borderColor: "#b8dce4",
        borderRadius: 14,

        backgroundColor: "#f2fbfd",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 2,
        },
        shadowOpacity: 0.06,
        shadowRadius: 4,

        elevation: 2,
    },

    appUpdateCardHeader: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,

        marginBottom: 10,
    },

    appUpdateCardTitle: {
        flex: 1,

        color: "#174c5c",

        fontSize: 16,
        fontWeight: "700",
    },

    appUpdateCardMessage: {
        color: "#405d66",

        fontSize: 13,
        lineHeight: 20,
    },

    appUpdateCardVersion: {
        marginTop: 10,

        color: "#60747c",

        fontSize: 12,
        lineHeight: 18,
    },

    appUpdateButton: {
        minHeight: 44,

        marginTop: 14,
        paddingHorizontal: 16,

        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,

        borderRadius: 10,

        backgroundColor: "#0e7185",
    },

    appUpdateButtonText: {
        color: "#ffffff",

        fontSize: 14,
        fontWeight: "700",
    },

    appUpdateDismissText: {
        marginTop: 12,

        textAlign: "center",

        color: "#60747c",

        fontSize: 13,
        fontWeight: "600",
    },
});
