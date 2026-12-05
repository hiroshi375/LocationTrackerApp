import { awaitMapLogPage, startMapLogPolling } from "../services/mapLogPolling";
import { recordRecordingMapDiagnostic, recordingMapDiagnosticsEnabled } from "../services/recordingMapDiagnosticService";
import { useRecordingMapEvidence } from "../hooks/useRecordingMapEvidence";
import { buildRecordingMapRoute, changedRecordingMapDistance, observeLiveReceiptProgress, type LiveReceiptProgress } from "../services/recordingMapRoute";
import { getCurrentUserProfile } from "../services/userProfileService";
import { watchLiveLocations } from "../services/liveLocationReadService";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useFocusEffect, useIsFocused } from "@react-navigation/native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { getCurrentUser } from "aws-amplify/auth";
import { useTour, useTourTarget } from "guideway";
import { getUrl } from "aws-amplify/storage";
import Constants from "expo-constants";
import * as Location from "expo-location";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    ActivityIndicator,
    AppState,
    Alert,
    Animated,
    FlatList,
    Image,
    Modal,
    Platform,
    Pressable,
    StyleSheet,
    Text,
    View,
} from "react-native";
import MapView, {
    Marker,
    Polyline,
    PROVIDER_GOOGLE,
    // UrlTile, // TODO: Pixelマップ実装時に使用予定
} from "react-native-maps";
import { client } from "../lib/client";
import type { RootStackParamList } from "../navigation/RootNavigator";
import { upsertRecordingSessionSummary } from "../services/recordingSessionService";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
    SAMPLE_ACTIVITY_LOCATION_LOGS,
    SAMPLE_ACTIVITY_SESSION,
    SAMPLE_ACTIVITY_SESSION_ID,
} from "../data/sampleActivity";
import { MaterialCommunityIcons } from "@expo/vector-icons";

type Props = NativeStackScreenProps<RootStackParamList, "LocationMap">;

type LocationLogItem = {
    id: string;
    userId?: string;
    latitude: number;
    longitude: number;
    accuracy?: number | null;
    recordedAt: string;
    memo?: string | null;
    recordingSessionId?: string | null;
    recordingSessionName?: string | null;
    source?: string | null;
};

type RecordingSessionItem = {
    id: string;
    recordingSessionId: string;
    userId: string;
    recordingSessionName?: string | null;
    startedAt: string;
    endedAt: string;
    distanceMeters: number;
    pointCount: number;
    sharedOwners?: string[] | null;
};

type UserProfileItem = {
    id: string;
    userId: string;
    email?: string | null;
    displayName?: string | null;
    iconImagePath?: string | null;
    weightKg?: number | null;
};

type MapLayerMode = "standard" | "satellite" | "retro" | "pixel";
type RouteViewMode = "current" | "route";

type MapLayerOption = {
    value: MapLayerMode;
    label: string;
};

type RecordingSessionListResult = {
    data?: any[] | null;
    errors?: unknown;
};

type LocationLogListResult = {
    data?: any[] | null;
    errors?: unknown;
    nextToken?: string | null;
};

const DEFAULT_LATITUDE_DELTA = 0.01;
const DEFAULT_LONGITUDE_DELTA = 0.01;
const ROUTE_OVERVIEW_EDGE_PADDING = {
    top: 180,
    right: 80,
    bottom: 280,
    left: 80,
};

const HISTORY_ROUTE_EDGE_PADDING = {
    top: 180,
    right: 80,
    bottom: 280,
    left: 80,
};

const CURRENT_LOCATION_LATITUDE_DELTA = 0.005;
const CURRENT_LOCATION_LONGITUDE_DELTA = 0.005;

const MAP_LAYER_MODE_STORAGE_KEY = "location-map-layer-mode";
const ROUTE_VIEW_MODE_STORAGE_KEY = "location-map-route-view-mode";
const CURRENT_LOCATION_TRACKING_STORAGE_KEY =
    "location-map-current-location-tracking";
const SHOW_POINTS_STORAGE_KEY = "location-map-show-points";

const MAP_LAYER_OPTIONS: MapLayerOption[] = [
    {
        value: "standard",
        label: "標準",
    },
    {
        value: "satellite",
        label: "航空写真",
    },
    {
        value: "retro",
        label: "レトロ風",
    },
    {
        value: "pixel",
        label: "ドット絵風",
    },
];

const retroMapStyle = [
    {
        elementType: "geometry",
        stylers: [{ color: "#ebe3cd" }],
    },
    {
        elementType: "labels.text.fill",
        stylers: [{ color: "#523735" }],
    },
    {
        elementType: "labels.text.stroke",
        stylers: [{ color: "#f5f1e6" }],
    },
    {
        featureType: "administrative",
        elementType: "geometry.stroke",
        stylers: [{ color: "#c9b2a6" }],
    },
    {
        featureType: "landscape.natural",
        elementType: "geometry",
        stylers: [{ color: "#dfd2ae" }],
    },
    {
        featureType: "poi",
        elementType: "geometry",
        stylers: [{ color: "#d9c99f" }],
    },
    {
        featureType: "poi.park",
        elementType: "geometry.fill",
        stylers: [{ color: "#a5b076" }],
    },
    {
        featureType: "road",
        elementType: "geometry",
        stylers: [{ color: "#d8b384" }],
    },
    {
        featureType: "road.arterial",
        elementType: "geometry",
        stylers: [{ color: "#c49a6c" }],
    },
    {
        featureType: "road.highway",
        elementType: "geometry",
        stylers: [{ color: "#b77b57" }],
    },
    {
        featureType: "transit.line",
        elementType: "geometry",
        stylers: [{ color: "#8f7d6a" }],
    },
    {
        featureType: "water",
        elementType: "geometry.fill",
        stylers: [{ color: "#9bbbd4" }],
    },
];

// 現在地を画面中央より少し上に見せるため、カメラ中心を少し南へずらす
const CAMERA_CENTER_LATITUDE_OFFSET = 0.0015;

// TODO: Pixelマップ実装時に使用予定
//const MAPTILER_API_KEY = process.env.EXPO_PUBLIC_MAPTILER_API_KEY;
//const MAPTILER_MAP_ID = process.env.EXPO_PUBLIC_MAPTILER_MAP_ID;

// TODO: Pixelマップ実装時に使用予定
// const mapTilerPixelTileUrl =
//    MAPTILER_API_KEY && MAPTILER_MAP_ID
//        ? `https://api.maptiler.com/maps/${MAPTILER_MAP_ID}/256/{z}/{x}/{y}.png?key=${MAPTILER_API_KEY}`
//        : undefined;

const START_PIN_IMAGE = require("../../assets/images/map-start-pin-marker.png");
const GOAL_PIN_IMAGE = require("../../assets/images/map-goal-pin-marker.png");
const ROUTE_ENDPOINT_MARKER_SIZE = 108;
const ROUTE_ENDPOINT_MARKER_ANCHOR_Y = 0.82;
/*
 * スタート／ゴールマーカーの先端位置補正。
 * 正の値で下方向へ移動する。
 */
const ROUTE_ENDPOINT_MARKER_VERTICAL_OFFSET = 6;
export default function LocationMapScreen({ route, navigation }: Props) {
    const isFocused = useIsFocused();
    const insets = useSafeAreaInsets();
    const { start: startTour } = useTour();
    const activityMapLayerTourRef = useTourTarget("activity-map-layer");
    const activityMapPointsTourRef = useTourTarget("activity-map-points");
    const activityMapRouteTourRef = useTourTarget("activity-map-route");
    const activityMapLogListTourRef = useTourTarget("activity-map-log-list");
    const mapRef = useRef<MapView | null>(null);
    const logsRequestGenerationRef = useRef(0);
    const appliedLogRequests = useRef(new WeakMap<LocationLogItem[], string>());
    const lastMapDiagnostic = useRef<string | null>(null);
    const hasFittedInitialRouteRef = useRef(false);
    const [logs, setLogs] = useState<LocationLogItem[]>([]);
    const [recordingSessionSummary, setRecordingSessionSummary] =
        useState<RecordingSessionItem | null>(null);
    const [showLocationLogList, setShowLocationLogList] = useState(false);
    const [showActivityHistoryMenu, setShowActivityHistoryMenu] =
        useState(false);
    const [selectedLogId, setSelectedLogId] = useState<string | null>(null);
    const [deletingLogId, setDeletingLogId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [hasLoaded, setHasLoaded] = useState(false);
    const [showPoints, setShowPoints] = useState(false);
    const [mapLayerMode, setMapLayerMode] = useState<MapLayerMode>("standard");
    const [isMapVisible, setIsMapVisible] = useState(true);
    const [routeViewMode, setRouteViewMode] = useState<RouteViewMode>("route");
    const [isCurrentLocationTracking, setIsCurrentLocationTracking] =
        useState(true);
    const [mapReady, setMapReady] = useState(false);
    const [currentUserIconUrl, setCurrentUserIconUrl] = useState<string | null>(
        null,
    );
    const [currentUserWeightKg, setCurrentUserWeightKg] = useState<
        number | null
    >(null);

    const selectedLocation = route.params?.selectedLocation ?? null;
    const routeRecordingSessionId = route.params?.recordingSessionId ?? null;
    const sharedLiveUserId = route.params?.sharedLiveUserId ?? null;
    const sharedLiveLocationId = route.params?.sharedLiveLocationId ?? null;
    const sharedLiveIsRecording = route.params?.sharedLiveIsRecording ?? false;
    const isSharedActivityHistory =
        route.params?.isSharedActivityHistory ?? false;
    const startMapTutorial = route.params?.startMapTutorial === true;
    const recordingIntervalMs = route.params?.recordingIntervalMs ?? null;
    const recordingDistanceMeters =
        route.params?.recordingDistanceMeters ?? null;

    const activeSessionId =
        selectedLocation?.recordingSessionId ?? routeRecordingSessionId ?? null;
    const isSampleActivity = activeSessionId === SAMPLE_ACTIVITY_SESSION_ID;
    /*
     * 共有中の現在地画面から開いた地図。
     *
     * 非記録中の共有ではrecordingSessionIdが存在しないため、
     * sharedLiveUserIdとsharedLiveLocationIdだけで共有地図と判定する。
     */
    const isSharedLiveLocationMap = Boolean(
        sharedLiveUserId && sharedLiveLocationId,
    );

    /*
     * 共有元が自動記録中で、かつセッションIDを持つ場合だけ
     * 共有ルートを取得・表示する。
     */
    const shouldShowSharedRoute =
        isSharedLiveLocationMap &&
        sharedLiveIsRecording &&
        Boolean(routeRecordingSessionId);

    /*
     * 非記録中の現在地共有。
     * 現在地だけを表示し、LocationLogやルート関連UIは表示しない。
     */
    const isSharedCurrentLocationOnlyMap =
        isSharedLiveLocationMap && !shouldShowSharedRoute;

    /*
     * ホーム画面の自動記録欄にある「地図で見る」から開いた場合。
     *
     * ホーム画面からは以下が渡される。
     * - recordingSessionId
     * - recordingIntervalMs
     * - recordingDistanceMeters
     *
     * セッション履歴からはrecordingSessionIdだけなので、
     * 過去セッションを自動記録中の地図として扱わない。
     */
    const isOwnLiveRecordingMap = Boolean(
        routeRecordingSessionId &&
        typeof recordingIntervalMs === "number" &&
        typeof recordingDistanceMeters === "number" &&
        !isSharedLiveLocationMap,
    );

    const isActivityHistoryMap = Boolean(
        routeRecordingSessionId &&
        !isOwnLiveRecordingMap &&
        !isSharedLiveLocationMap,
    );

    const routeEvidence = useRecordingMapEvidence(
        !isSampleActivity && !isSharedActivityHistory && (isOwnLiveRecordingMap || isActivityHistoryMap) ? activeSessionId : null,
        isOwnLiveRecordingMap,
        isFocused,
    );
    const [canCompareDistances, setCanCompareDistances] = useState(false);
    useFocusEffect(useCallback(() => {
        setCanCompareDistances(false);
        if (!isActivityHistoryMap || !routeEvidence) return;
        let active = true;
        void getCurrentUserProfile().then(profile => {
            if (active) setCanCompareDistances(profile?.role === "admin");
        }).catch(() => {
            if (active) setCanCompareDistances(false);
        });
        return () => { active = false; };
    }, [isActivityHistoryMap, routeEvidence]));

    const diagnosticSessionId = recordingMapDiagnosticsEnabled && isOwnLiveRecordingMap && !isSampleActivity
        ? activeSessionId : null;
    const liveReceiptSessionId = Platform.OS === "android" && isOwnLiveRecordingMap && !isSampleActivity
        ? activeSessionId : null;
    const sessionLogs = useMemo(() => logs.filter(log => log.recordingSessionId === activeSessionId), [logs, activeSessionId]);
    const latestLiveCloudAtMs = useMemo(() => latestLocationLogTime(sessionLogs), [sessionLogs]);
    const latestLiveReceiptAtMs = routeEvidence?.receipts.at(-1)?.recordedAtMs ?? null;
    const receiptProgress = useRef<{ sessionId: string; value: LiveReceiptProgress } | null>(null);
    const [receiptFallbackSessionId, setReceiptFallbackSessionId] = useState<string | null>(null);
    const useReceiptFallback = liveReceiptSessionId !== null && receiptFallbackSessionId === liveReceiptSessionId
        && routeEvidence?.stoppedAtMs === undefined;
    useEffect(() => {
        if (!liveReceiptSessionId || !isFocused || routeEvidence?.stoppedAtMs !== undefined) {
            receiptProgress.current = null;
            return;
        }
        if (useReceiptFallback) return;
        const previous = receiptProgress.current?.sessionId === liveReceiptSessionId ? receiptProgress.current.value : null;
        const nowMs = Date.now();
        const progress = observeLiveReceiptProgress(previous, latestLiveReceiptAtMs, latestLiveCloudAtMs, nowMs);
        receiptProgress.current = progress && { sessionId: liveReceiptSessionId, value: progress };
        if (progress?.fallback) {
            setReceiptFallbackSessionId(liveReceiptSessionId);
            recordRecordingMapDiagnostic(liveReceiptSessionId, "live-route-filter-switch", {
                reason: "stale-route-receipts", from: "android-projection", to: "legacy",
                latestUsableReceiptAtMs: progress.receiptAtMs, latestAppliedRecordedAtMs: progress.cloudAtMs,
                stalledForMs: nowMs - progress.observedSinceMs, cloudAdvances: progress.cloudAdvances,
            });
        }
    }, [liveReceiptSessionId, isFocused, routeEvidence?.stoppedAtMs, latestLiveReceiptAtMs, latestLiveCloudAtMs, useReceiptFallback]);
    const { displayedSessionRoute, projectionOmissions, projectionFallback } = useMemo(() => {
        const projectionOmissions = new Map<LocationLogItem, string>();
        let projectionFallback: string | null = null;
        if (useReceiptFallback) return { displayedSessionRoute: null, projectionOmissions, projectionFallback: "stale-route-receipts" };
        if (!routeEvidence) return { displayedSessionRoute: null, projectionOmissions, projectionFallback };
        const displayedSessionRoute = buildRecordingMapRoute(sessionLogs, routeEvidence, buildRouteLogs(sessionLogs),
            diagnosticSessionId ? {
                onOmitted: (log, reason) => projectionOmissions.set(log, reason),
                onFallback: reason => { projectionFallback = reason; },
            } : undefined);
        return { displayedSessionRoute, projectionOmissions, projectionFallback };
    }, [sessionLogs, routeEvidence, diagnosticSessionId, useReceiptFallback]);

    /*
     * 自分の自動記録中とアクティビティ履歴では、
     * 共通のアクティビティ地図UIを使用する。
     *
     * 共有地図は従来UIのままとする。
     */
    const useActivityStyleMap =
        isActivityHistoryMap ||
        isOwnLiveRecordingMap ||
        isSharedLiveLocationMap;

    const shouldShowLiveCurrentLocation =
        isOwnLiveRecordingMap || isSharedLiveLocationMap;

    /*
     * ルートを伴うライブ地図。
     * 非記録中の共有は現在地表示だけなので含めない。
     */
    const isLiveRecordingMap = isOwnLiveRecordingMap || shouldShowSharedRoute;

    const recordingIntervalSeconds =
        typeof recordingIntervalMs === "number"
            ? Math.round(recordingIntervalMs / 1000)
            : null;

    const shouldShowRecordingSettings =
        Boolean(activeSessionId) &&
        recordingIntervalSeconds !== null &&
        typeof recordingDistanceMeters === "number";

    const [currentLocation, setCurrentLocation] = useState<{
        latitude: number;
        longitude: number;
    } | null>(null);
    const [currentLocationScreenPoint, setCurrentLocationScreenPoint] =
        useState<{
            x: number;
            y: number;
        } | null>(null);
    const [startLocationScreenPoint, setStartLocationScreenPoint] = useState<{
        x: number;
        y: number;
    } | null>(null);

    const [endLocationScreenPoint, setEndLocationScreenPoint] = useState<{
        x: number;
        y: number;
    } | null>(null);
    const currentLocationOpacity = useRef(new Animated.Value(1)).current;

    const [currentAddress, setCurrentAddress] = useState<string>("");
    const [addressLoading, setAddressLoading] = useState(false);

    const [currentDateTime, setCurrentDateTime] = useState(() => new Date());

    const lastAddressLookupRef = useRef<{
        latitude: number;
        longitude: number;
        lookedUpAt: number;
    } | null>(null);

    const [hasLoadedMapPreferences, setHasLoadedMapPreferences] =
        useState(false);
    const [hasLoadedMapLayerMode, setHasLoadedMapLayerMode] = useState(false);

    const updateCurrentLocationScreenPoint = useCallback(async () => {
        if (
            !mapReady ||
            !shouldShowLiveCurrentLocation ||
            !currentLocation ||
            !mapRef.current
        ) {
            setCurrentLocationScreenPoint(null);
            return;
        }

        try {
            const point =
                await mapRef.current.pointForCoordinate(currentLocation);

            setCurrentLocationScreenPoint({
                x: point.x,
                y: point.y,
            });
        } catch (error) {
            console.error("Current location screen point error:", error);
            setCurrentLocationScreenPoint(null);
        }
    }, [mapReady, shouldShowLiveCurrentLocation, currentLocation]);

    const updateRouteEndpointScreenPoints = useCallback(async () => {
        if (
            !mapReady ||
            !mapRef.current ||
            !isMapVisible ||
            isSharedCurrentLocationOnlyMap
        ) {
            setStartLocationScreenPoint(null);
            setEndLocationScreenPoint(null);
            return;
        }

        const currentMap = mapRef.current;

        const sessionRouteLogs = activeSessionId
            ? displayedSessionRoute?.logs ?? buildRouteLogs(
                  logs.filter(
                      (log) => log.recordingSessionId === activeSessionId,
                  ),
              )
            : [];

        const startLocation =
            sessionRouteLogs.length > 0 ? sessionRouteLogs[0] : null;

        /*
         * 自動記録中は従来どおりゴールを表示しない。
         */
        const endLocation =
            !isLiveRecordingMap && sessionRouteLogs.length > 1
                ? sessionRouteLogs[sessionRouteLogs.length - 1]
                : null;

        try {
            const [startPoint, endPoint] = await Promise.all([
                startLocation
                    ? currentMap.pointForCoordinate({
                          latitude: startLocation.latitude,
                          longitude: startLocation.longitude,
                      })
                    : Promise.resolve(null),

                endLocation
                    ? currentMap.pointForCoordinate({
                          latitude: endLocation.latitude,
                          longitude: endLocation.longitude,
                      })
                    : Promise.resolve(null),
            ]);

            /*
             * await中に画面遷移などでMapViewが破棄された場合は、
             * 取得結果を反映しない。
             */
            if (!mapRef.current || !isMapVisible) {
                return;
            }

            if (startPoint) {
                setStartLocationScreenPoint({
                    x: startPoint.x,
                    y: startPoint.y,
                });
            } else {
                setStartLocationScreenPoint(null);
            }

            if (endPoint) {
                setEndLocationScreenPoint({
                    x: endPoint.x,
                    y: endPoint.y,
                });
            } else {
                setEndLocationScreenPoint(null);
            }
        } catch (error) {
            /*
             * MapView生成・破棄の境界では
             * pointForCoordinate() が一時的に失敗する可能性がある。
             */
            console.log(
                "[LocationMapScreen] Route endpoint screen point skipped:",
                error,
            );
        }
    }, [
        displayedSessionRoute,
        mapReady,
        isMapVisible,
        isSharedCurrentLocationOnlyMap,
        activeSessionId,
        logs,
        isLiveRecordingMap,
    ]);

    const refreshRouteEndpointMarkersAfterMapSettled = useCallback(() => {
        if (!mapReady || !isMapVisible || !mapRef.current) {
            return;
        }

        const refresh = () => {
            if (!mapReady || !isMapVisible || !mapRef.current) {
                return;
            }

            void updateRouteEndpointScreenPoints();
        };

        setTimeout(refresh, 150);
        setTimeout(refresh, 450);
        setTimeout(refresh, 800);
    }, [mapReady, isMapVisible, updateRouteEndpointScreenPoints]);

    const loadLogs = useCallback(
        async (showLoading: boolean = true, liveRead = false) => {
            const generation = ++logsRequestGenerationRef.current;
            const requestId = `${route.key}:${generation}`;
            const startedAtMs = Date.now();
            const allData: any[] = [];
            let outcome = "skipped";
            let phase = "initial-auth";
            let pages = 0;
            let errorCount = 0;
            let receivedCount = 0;
            let latestFetchedRecordedAtMs: number | null = null;
            let latestFetchedCreatedAtMs: number | null = null;
            let eligibleCount: number | null = null;
            let items: LocationLogItem[] | undefined;
            if (diagnosticSessionId) recordRecordingMapDiagnostic(diagnosticSessionId, "query-start", {
                requestId, showLoading, appState: AppState.currentState,
            });
            try {
                if (showLoading) {
                    setLoading(true);
                }
                /*
                 * Guideway用サンプルはローカル固定データを使用する。
                 * DynamoDB / AppSyncへはアクセスしない。
                 */
                if (isSampleActivity) {
                    setLogs([...SAMPLE_ACTIVITY_LOCATION_LOGS]);
                    return;
                }
                /*
                 * 非記録中の共有ではLocationLogを取得しない。
                 * 共有元が自動記録中でも、セッションIDがない場合は取得しない。
                 */
                if (isSharedLiveLocationMap && !shouldShowSharedRoute) {
                    setLogs([]);
                    return;
                }

                if (isSharedLiveLocationMap && !activeSessionId) {
                    setLogs([]);
                    return;
                }

                const currentUser = await getCurrentUser();
                if (generation !== logsRequestGenerationRef.current) {
                    outcome = "superseded";
                    return;
                }

                phase = "cloud-query";
                let nextToken: string | null = null;

                const locationLogModel = client.models.LocationLog as any;

                if (activeSessionId) {
                    /*
                     * recordingSessionId + recordedAt のGSIを使用する。
                     *
                     * 従来:
                     *   LocationLog.list()
                     *   + filter(recordingSessionId)
                     *
                     * 変更後:
                     *   recordingSessionIdをPartition Keyとする
                     *   DynamoDB Queryで対象sessionだけを直接取得する。
                     *
                     * recordedAtがSort Keyなので、
                     * sortDirection: "ASC" で時系列順に取得する。
                     */
                    do {
                        if (diagnosticSessionId) recordRecordingMapDiagnostic(diagnosticSessionId, "query-page-start", {
                            requestId, page: pages + 1,
                        });
                        const pageRequest: Promise<LocationLogListResult> =
                            locationLogModel.listLocationLogsBySessionAndRecordedAt({
                                recordingSessionId: activeSessionId,
                                sortDirection: "ASC",
                                limit: 1000,
                                nextToken: nextToken ?? undefined,
                            });
                        const result = await (liveRead
                            ? awaitMapLogPage(pageRequest, request => {
                                  client.cancel(request, "Live map LocationLog query timed out");
                              })
                            : pageRequest);

                        console.log(
                            "[LocationMapScreen] LocationLog GSI query result:",
                            {
                                activeSessionId,
                                dataCount: result.data?.length ?? 0,
                                nextToken: result.nextToken ?? null,
                                errors: result.errors ?? null,
                            },
                        );

                        if (diagnosticSessionId) {
                            pages++;
                            receivedCount += result.data?.length ?? 0;
                            latestFetchedRecordedAtMs = latestLocationLogTime(result.data ?? [], "recordedAt", latestFetchedRecordedAtMs);
                            latestFetchedCreatedAtMs = latestLocationLogTime(result.data ?? [], "createdAt", latestFetchedCreatedAtMs);
                        }
                        if (result.errors) {
                            outcome = "graphql-error";
                            errorCount = Array.isArray(result.errors) ? result.errors.length : 1;
                            console.error(
                                "LocationLog session GSI query errors:",
                                result.errors,
                            );
                            return;
                        }

                        allData.push(...(result.data ?? []));
                        nextToken = result.nextToken ?? null;
                    } while (nextToken);
                } else {
                    /*
                     * activeSessionIdを持たない特殊な表示については、
                     * これまでどおり通常のlist()を使用する。
                     *
                     * 通常の「地図で見る」ではactiveSessionIdがあるため、
                     * この経路には入らない。
                     */
                    do {
                        const result = (await locationLogModel.list({
                            limit: 1000,
                            nextToken: nextToken ?? undefined,
                        })) as LocationLogListResult;

                        console.log(
                            "[LocationMapScreen] LocationLog list result:",
                            {
                                activeSessionId,
                                dataCount: result.data?.length ?? 0,
                                nextToken: result.nextToken ?? null,
                                errors: result.errors ?? null,
                            },
                        );

                        if (result.errors) {
                            console.error(
                                "LocationLog list errors:",
                                result.errors,
                            );
                            return;
                        }

                        allData.push(...(result.data ?? []));
                        nextToken = result.nextToken ?? null;
                    } while (nextToken);
                }

                phase = "final-auth";
                if (diagnosticSessionId) recordRecordingMapDiagnostic(diagnosticSessionId, "query-fetched", {
                    requestId, durationMs: Date.now() - startedAtMs, pages, receivedCount,
                    latestFetchedRecordedAtMs, latestFetchedCreatedAtMs,
                });
                const latestUser = await getCurrentUser();
                if (generation !== logsRequestGenerationRef.current) {
                    outcome = "superseded";
                    return;
                }
                if (latestUser.userId !== currentUser.userId) {
                    outcome = "user-changed";
                    return;
                }
                phase = "normalization";

                const filteredData = allData.filter((item) => {
                    if (
                        activeSessionId &&
                        item?.recordingSessionId !== activeSessionId
                    ) {
                        return false;
                    }
                    if (isSharedLiveLocationMap) {
                        return item?.userId === sharedLiveUserId;
                    }
                    if (isSharedActivityHistory) {
                        // 共有履歴はAppSyncの共有認可に従う（本人の記録とは扱わない）。
                        return true;
                    }
                    return item?.userId === currentUser.userId;
                });
                eligibleCount = filteredData.length;
                items = normalizeLocationLogs(filteredData);
                if (diagnosticSessionId) appliedLogRequests.current.set(items, requestId);
                setLogs(items);
                outcome = "scheduled-for-commit";

                console.log("[LocationMapScreen] LocationLog load completed:", {
                    activeSessionId,
                    queryType: activeSessionId ? "GSI" : "LIST",
                    count: items.length,
                });
            } catch (error) {
                outcome = liveRead && client.isCancelError(error) ? "query-canceled" : "exception";
                console.error("Map loadLogs error:", error);
            } finally {
                if (diagnosticSessionId) recordRecordingMapDiagnostic(diagnosticSessionId, "query-result", {
                    requestId, durationMs: Date.now() - startedAtMs, outcome, phase, pages, errorCount,
                    receivedCount, latestFetchedRecordedAtMs, latestFetchedCreatedAtMs, eligibleCount,
                    normalizedCount: items?.length ?? null,
                    latestNormalizedRecordedAtMs: items?.length ? Date.parse(items[0].recordedAt) : null,
                });
                if (generation === logsRequestGenerationRef.current) {
                    if (showLoading) setLoading(false);
                    setHasLoaded(true);
                }
            }
        },
        [
            activeSessionId,
            diagnosticSessionId,
            route.key,
            isSampleActivity,
            isSharedLiveLocationMap,
            isSharedActivityHistory,
            sharedLiveUserId,
            shouldShowSharedRoute,
        ],
    );

    const loadRecordingSessionSummary = useCallback(
        async (recordingSessionId: string) => {
            try {
                if (recordingSessionId === SAMPLE_ACTIVITY_SESSION_ID) {
                    setRecordingSessionSummary({
                        id: SAMPLE_ACTIVITY_SESSION.id,
                        recordingSessionId:
                            SAMPLE_ACTIVITY_SESSION.recordingSessionId,
                        userId: SAMPLE_ACTIVITY_SESSION.userId,
                        recordingSessionName:
                            SAMPLE_ACTIVITY_SESSION.recordingSessionName,
                        startedAt: SAMPLE_ACTIVITY_SESSION.startAt,
                        endedAt: SAMPLE_ACTIVITY_SESSION.endAt,
                        distanceMeters: SAMPLE_ACTIVITY_SESSION.distanceMeters,
                        pointCount: SAMPLE_ACTIVITY_SESSION.pointCount,
                        sharedOwners: [],
                    });

                    return;
                }
                const recordingSessionModel = client.models
                    .RecordingSession as any;

                const result = (await recordingSessionModel.list({
                    filter: {
                        recordingSessionId: {
                            eq: recordingSessionId,
                        },
                    },
                    limit: 1000,
                })) as RecordingSessionListResult;

                if (result.errors) {
                    console.error(
                        "RecordingSession summary load errors:",
                        result.errors,
                    );
                    return;
                }

                const currentUser = await getCurrentUser();
                const items = result.data ?? [];
                const item = items.find(
                    (candidate: any) =>
                        candidate?.recordingSessionId === recordingSessionId &&
                        (isSharedLiveLocationMap
                            ? candidate.userId === sharedLiveUserId
                            : isSharedActivityHistory
                              ? candidate.userId === currentUser.userId ||
                                (Array.isArray(candidate.sharedOwners) &&
                                    candidate.sharedOwners.includes(
                                        currentUser.userId,
                                    ))
                              : candidate.userId === currentUser.userId),
                );

                if (!item) {
                    setRecordingSessionSummary(null);
                    return;
                }

                setRecordingSessionSummary({
                    id: item.id,
                    recordingSessionId: item.recordingSessionId,
                    userId: item.userId,
                    recordingSessionName: item.recordingSessionName ?? null,
                    startedAt: item.startedAt,
                    endedAt: item.endedAt,
                    distanceMeters: Number(item.distanceMeters ?? 0),
                    pointCount: Number(item.pointCount ?? 0),
                    sharedOwners: Array.isArray(item.sharedOwners)
                        ? item.sharedOwners
                        : [],
                });
            } catch (error) {
                console.error("RecordingSession summary load error:", error);
            }
        },
        [isSharedLiveLocationMap, sharedLiveUserId, isSharedActivityHistory],
    );

    const handleSelectLocationLog = useCallback((log: LocationLogItem) => {
        setSelectedLogId(log.id);

        mapRef.current?.animateToRegion(
            {
                latitude: log.latitude,
                longitude: log.longitude,
                latitudeDelta: 0.003,
                longitudeDelta: 0.003,
            },
            300,
        );
    }, []);

    const deleteLocationLog = useCallback(
        async (log: LocationLogItem) => {
            if (isSampleActivity) {
                return;
            }
            if (
                !activeSessionId ||
                isSharedLiveLocationMap ||
                isSharedActivityHistory
            ) {
                Alert.alert(
                    "削除できません",
                    "共有された位置記録は削除できません。",
                );
                return;
            }

            try {
                setDeletingLogId(log.id);
                const currentUser = await getCurrentUser();
                // 画面表示を信用せず、削除対象をサーバーから再取得して照合する。
                const target = (await (client.models.LocationLog as any).get({
                    id: log.id,
                })) as {
                    data?: {
                        id: string;
                        userId?: string | null;
                        recordingSessionId?: string | null;
                    } | null;
                    errors?: readonly unknown[];
                };
                if (
                    target.errors?.length ||
                    !target.data ||
                    target.data.userId !== currentUser.userId ||
                    target.data.recordingSessionId !== activeSessionId
                ) {
                    throw new Error(
                        "[RecordingSecurity] LocationLog delete owner mismatch",
                    );
                }
                if ((await getCurrentUser()).userId !== currentUser.userId) {
                    throw new Error(
                        "[RecordingSecurity] Signed-in user changed before delete",
                    );
                }

                const deleteResult = await client.models.LocationLog.delete({
                    id: log.id,
                });

                if (deleteResult.errors) {
                    console.error(
                        "[LocationMapScreen] LocationLog delete errors:",
                        deleteResult.errors,
                    );

                    Alert.alert(
                        "削除エラー",
                        "位置記録を削除できませんでした。",
                    );
                    return;
                }

                if (selectedLogId === log.id) {
                    setSelectedLogId(null);
                }

                /*
                 * 削除後のLocationLogを再取得する。
                 * これにより地図・Polyline・ポイント件数も更新される。
                 */
                await loadLogs(false);

                /*
                 * RecordingSessionの
                 * ・開始時刻
                 * ・終了時刻
                 * ・距離
                 * ・ポイント数
                 * ・アクティビティ判定
                 * なども再計算する。
                 */
                await upsertRecordingSessionSummary(
                    activeSessionId,
                    recordingSessionSummary?.recordingSessionName ?? null,
                    recordingSessionSummary?.sharedOwners ?? [],
                );

                await loadRecordingSessionSummary(activeSessionId);

                Alert.alert("削除完了", "位置記録を削除しました。");
            } catch (error) {
                console.error(
                    "[LocationMapScreen] LocationLog delete error:",
                    error,
                );

                Alert.alert("削除エラー", "位置記録の削除に失敗しました。");
            } finally {
                setDeletingLogId(null);
            }
        },
        [
            activeSessionId,
            isSampleActivity,
            isSharedLiveLocationMap,
            isSharedActivityHistory,
            loadLogs,
            loadRecordingSessionSummary,
            recordingSessionSummary,
            selectedLogId,
        ],
    );

    const handleDeleteLocationLog = useCallback(
        (log: LocationLogItem) => {
            const sessionLogCount = logs.filter(
                (item) => item.recordingSessionId === activeSessionId,
            ).length;

            if (sessionLogCount <= 1) {
                Alert.alert(
                    "削除できません",
                    "アクティビティには最低1件の位置記録を残す必要があります。",
                );
                return;
            }
            const accuracyText =
                log.accuracy !== null && log.accuracy !== undefined
                    ? `${Number(log.accuracy).toFixed(1)}m`
                    : "不明";

            const sourceText =
                log.source === "background" ? "background" : "foreground";

            Alert.alert(
                "位置記録を削除",
                [
                    `${formatTimeWithSeconds(log.recordedAt)} の位置記録を削除しますか？`,
                    "",
                    `取得元: ${sourceText}`,
                    `精度: ${accuracyText}`,
                ].join("\n"),
                [
                    {
                        text: "キャンセル",
                        style: "cancel",
                    },
                    {
                        text: "削除",
                        style: "destructive",
                        onPress: () => {
                            void deleteLocationLog(log);
                        },
                    },
                ],
            );
        },
        [activeSessionId, deleteLocationLog, logs],
    );

    const loadCurrentUserProfileIcon = useCallback(async () => {
        try {
            const currentUser = await getCurrentUser();

            const targetUserId = sharedLiveUserId ?? currentUser.userId;

            const userProfileModel = client.models.UserProfile as any;

            const result = await userProfileModel.list({
                filter: {
                    userId: {
                        eq: targetUserId,
                    },
                },
                limit: 1000,
            });

            if (result.errors) {
                console.error("UserProfile icon load errors:", result.errors);
                setCurrentUserIconUrl(null);
                return;
            }

            const profiles = (result.data ?? []) as UserProfileItem[];

            const targetProfile =
                profiles.find((profile) => profile.userId === targetUserId) ??
                null;

            setCurrentUserWeightKg(
                typeof targetProfile?.weightKg === "number"
                    ? targetProfile.weightKg
                    : null,
            );

            const profileWithIcon =
                profiles.find(
                    (profile) =>
                        profile.userId === targetUserId &&
                        !!profile.iconImagePath,
                ) ?? null;

            if (!profileWithIcon?.iconImagePath) {
                setCurrentUserIconUrl(null);
                return;
            }

            const urlResult = await getUrl({
                path: profileWithIcon.iconImagePath,
                options: {
                    expiresIn: 3600,
                },
            });

            setCurrentUserIconUrl(urlResult.url.toString());
        } catch (error) {
            console.error("Current user profile icon load error:", error);
            setCurrentUserIconUrl(null);
        }
    }, [sharedLiveUserId]);

    useEffect(() => {
        const loadMapPreferences = async () => {
            try {
                const [
                    savedShowPoints,
                    savedRouteViewMode,
                    savedCurrentLocationTracking,
                ] = await Promise.all([
                    AsyncStorage.getItem(SHOW_POINTS_STORAGE_KEY),
                    AsyncStorage.getItem(ROUTE_VIEW_MODE_STORAGE_KEY),
                    AsyncStorage.getItem(CURRENT_LOCATION_TRACKING_STORAGE_KEY),
                ]);

                if (isActivityHistoryMap) {
                    /*
                     * アクティビティ履歴から地図を開いた場合は、
                     * 大量のMarkerを初期表示しない。
                     *
                     * 「ポイント表示」ボタンを押した場合のみ表示する。
                     */
                    setShowPoints(false);
                } else if (savedShowPoints === "true") {
                    setShowPoints(true);
                } else if (savedShowPoints === "false") {
                    setShowPoints(false);
                }

                if (isActivityHistoryMap) {
                    /*
                     * 過去アクティビティでは、
                     * 保存値に関係なく常にルート全体表示にする。
                     */
                    setRouteViewMode("route");
                } else if (isOwnLiveRecordingMap) {
                    /*
                     * 自動記録中の地図では、
                     * 前回保存した表示方法を復元する。
                     */
                    if (
                        savedRouteViewMode === "current" ||
                        savedRouteViewMode === "route"
                    ) {
                        setRouteViewMode(savedRouteViewMode);
                    } else if (savedRouteViewMode === "none") {
                        /*
                         * 旧仕様の "none" は、
                         * 「現在地を表示 + 追跡しない」として移行する。
                         */
                        setRouteViewMode("current");
                        setIsCurrentLocationTracking(false);
                    }

                    /*
                     * 新仕様の追跡設定を復元する。
                     */
                    if (savedCurrentLocationTracking === "true") {
                        setIsCurrentLocationTracking(true);
                    } else if (savedCurrentLocationTracking === "false") {
                        setIsCurrentLocationTracking(false);
                    }
                } else if (
                    savedRouteViewMode === "current" ||
                    savedRouteViewMode === "route"
                ) {
                    /*
                     * その他の地図については、
                     * 従来どおり保存済みの表示方法があれば復元する。
                     */
                    setRouteViewMode(savedRouteViewMode);
                } else if (savedRouteViewMode === "none") {
                    /*
                     * 旧設定との互換性。
                     */
                    setRouteViewMode("current");
                }
            } catch (error) {
                console.error("Load map preferences error:", error);
            } finally {
                setHasLoadedMapPreferences(true);
            }
        };

        void loadMapPreferences();
    }, [isActivityHistoryMap, isOwnLiveRecordingMap]);

    useEffect(() => {
        if (!hasLoadedMapPreferences) {
            return;
        }

        const saveShowPoints = async () => {
            try {
                await AsyncStorage.setItem(
                    SHOW_POINTS_STORAGE_KEY,
                    String(showPoints),
                );
            } catch (error) {
                console.error("Save show points setting error:", error);
            }
        };

        void saveShowPoints();
    }, [hasLoadedMapPreferences, showPoints]);

    useEffect(() => {
        if (!hasLoadedMapPreferences) {
            return;
        }

        /*
         * 表示方法は、自分の自動記録中の地図で選択した値だけを保存する。
         *
         * 過去アクティビティでは常に route を使用するが、
         * その route で保存済み設定を上書きしない。
         */
        if (!isOwnLiveRecordingMap) {
            return;
        }

        const saveRouteViewMode = async () => {
            try {
                await AsyncStorage.setItem(
                    ROUTE_VIEW_MODE_STORAGE_KEY,
                    routeViewMode,
                );
            } catch (error) {
                console.error("Save route view mode error:", error);
            }
        };

        void saveRouteViewMode();
    }, [hasLoadedMapPreferences, isOwnLiveRecordingMap, routeViewMode]);

    useEffect(() => {
        if (!hasLoadedMapPreferences) {
            return;
        }

        /*
         * 「追跡する / 追跡しない」は、
         * 自分の自動記録中の地図で選択した値だけを保存する。
         *
         * 過去アクティビティを開いたことで
         * 保存済みの追跡設定を上書きしない。
         */
        if (!isOwnLiveRecordingMap) {
            return;
        }

        const saveCurrentLocationTracking = async () => {
            try {
                await AsyncStorage.setItem(
                    CURRENT_LOCATION_TRACKING_STORAGE_KEY,
                    String(isCurrentLocationTracking),
                );
            } catch (error) {
                console.error(
                    "Save current location tracking setting error:",
                    error,
                );
            }
        };

        void saveCurrentLocationTracking();
    }, [
        hasLoadedMapPreferences,
        isOwnLiveRecordingMap,
        isCurrentLocationTracking,
    ]);

    useEffect(() => {
        const loadMapLayerMode = async () => {
            try {
                const savedValue = await AsyncStorage.getItem(
                    MAP_LAYER_MODE_STORAGE_KEY,
                );

                if (
                    savedValue === "standard" ||
                    savedValue === "satellite" ||
                    savedValue === "retro" ||
                    savedValue === "pixel"
                ) {
                    setMapLayerMode(savedValue);
                }
            } catch (error) {
                console.error("Load map layer mode error:", error);
            } finally {
                setHasLoadedMapLayerMode(true);
            }
        };

        void loadMapLayerMode();
    }, []);

    useEffect(() => {
        if (!hasLoadedMapLayerMode) {
            return;
        }

        const saveMapLayerMode = async () => {
            try {
                await AsyncStorage.setItem(
                    MAP_LAYER_MODE_STORAGE_KEY,
                    mapLayerMode,
                );
            } catch (error) {
                console.error("Save map layer mode error:", error);
            }
        };

        void saveMapLayerMode();
    }, [hasLoadedMapLayerMode, mapLayerMode]);

    // ドット絵風ではMapViewを表示しないため、
    // 以前の地図上の現在地表示位置をクリアする
    useEffect(() => {
        if (mapLayerMode === "pixel") {
            setCurrentLocationScreenPoint(null);
        }
    }, [mapLayerMode]);

    useEffect(() => {
        if (!isOwnLiveRecordingMap) {
            return;
        }

        let subscription: Location.LocationSubscription | null = null;
        let cancelled = false;

        const startWatchingCurrentLocation = async () => {
            try {
                const permission =
                    await Location.requestForegroundPermissionsAsync();

                if (permission.status !== "granted") {
                    console.log("Location permission not granted");
                    return;
                }

                const servicesEnabled =
                    await Location.hasServicesEnabledAsync();

                if (!servicesEnabled) {
                    console.log("Location services are disabled");
                    return;
                }

                try {
                    const firstLocation =
                        await Location.getCurrentPositionAsync({
                            accuracy: Location.Accuracy.Balanced,
                        });

                    if (!cancelled) {
                        setCurrentLocation({
                            latitude: firstLocation.coords.latitude,
                            longitude: firstLocation.coords.longitude,
                        });
                    }
                } catch (error) {
                    console.log(
                        "Initial current location unavailable. Trying last known location.",
                        error,
                    );

                    const lastKnownLocation =
                        await Location.getLastKnownPositionAsync();

                    if (!cancelled && lastKnownLocation) {
                        setCurrentLocation({
                            latitude: lastKnownLocation.coords.latitude,
                            longitude: lastKnownLocation.coords.longitude,
                        });
                    }
                }

                subscription = await Location.watchPositionAsync(
                    {
                        accuracy: Location.Accuracy.Balanced,
                        timeInterval: 2000,
                        distanceInterval: 1,
                    },
                    (location) => {
                        setCurrentLocation({
                            latitude: location.coords.latitude,
                            longitude: location.coords.longitude,
                        });
                    },
                );
            } catch (error) {
                console.error("Watch current location error:", error);
            }
        };

        void startWatchingCurrentLocation();

        return () => {
            cancelled = true;
            subscription?.remove();
        };
    }, [isOwnLiveRecordingMap]);

    useEffect(() => {
        if (
            !isFocused ||
            !isSharedLiveLocationMap ||
            !sharedLiveUserId ||
            !sharedLiveLocationId
        ) {
            return;
        }

        const subscription = watchLiveLocations({
                filter: {
                    userId: {
                        eq: sharedLiveUserId,
                    },
                    isActive: {
                        eq: true,
                    },
                },
                onItems: (items: any[]) => {
                    const validItems = (items ?? [])
                        .filter((item) => {
                            if (sharedLiveLocationId) {
                                return item.id === sharedLiveLocationId;
                            }

                            return true;
                        })
                        .filter(
                            (item) =>
                                Number.isFinite(Number(item.latitude)) &&
                                Number.isFinite(Number(item.longitude)),
                        )
                        .sort((a, b) => {
                            const aTime = new Date(
                                a.updatedAt ?? a.recordedAt ?? 0,
                            ).getTime();
                            const bTime = new Date(
                                b.updatedAt ?? b.recordedAt ?? 0,
                            ).getTime();

                            return bTime - aTime;
                        });

                    const latest = validItems[0];

                    if (!latest) {
                        setCurrentLocation(null);
                        return;
                    }

                    setCurrentLocation({
                        latitude: Number(latest.latitude),
                        longitude: Number(latest.longitude),
                    });
                },
                onError: (error: unknown) => {
                    setCurrentLocation(null);
                    console.error("Shared LiveLocation refresh error:", error);
                },
            });

        return () => {
            subscription.unsubscribe();
        };
    }, [isFocused, isSharedLiveLocationMap, sharedLiveUserId, sharedLiveLocationId]);

    useEffect(() => {
        if (!shouldShowLiveCurrentLocation) {
            setCurrentLocation(null);
            setCurrentLocationScreenPoint(null);
        }
    }, [shouldShowLiveCurrentLocation]);

    useEffect(() => {
        if (!shouldShowLiveCurrentLocation || !currentLocationScreenPoint) {
            currentLocationOpacity.setValue(1);
            return;
        }

        const animation = Animated.loop(
            Animated.sequence([
                Animated.timing(currentLocationOpacity, {
                    toValue: 0.25,
                    duration: 600,
                    useNativeDriver: true,
                }),
                Animated.timing(currentLocationOpacity, {
                    toValue: 1,
                    duration: 600,
                    useNativeDriver: true,
                }),
            ]),
        );

        animation.start();

        return () => {
            animation.stop();
            currentLocationOpacity.setValue(1);
        };
    }, [
        shouldShowLiveCurrentLocation,
        currentLocationScreenPoint,
        currentLocationOpacity,
    ]);

    useEffect(() => {
        if (!hasLoadedMapPreferences) {
            return;
        }

        if (!mapReady) {
            return;
        }

        if (!shouldShowLiveCurrentLocation) {
            return;
        }

        if (!currentLocation) {
            return;
        }

        if (routeViewMode !== "current" || !isCurrentLocationTracking) {
            return;
        }

        mapRef.current?.animateToRegion(
            getCurrentLocationRegion(currentLocation),
            500,
        );
    }, [
        hasLoadedMapPreferences,
        mapReady,
        shouldShowLiveCurrentLocation,
        currentLocation,
        routeViewMode,
        isCurrentLocationTracking,
    ]);

    useEffect(() => {
        if (!hasLoadedMapPreferences) {
            return;
        }

        if (!mapReady) {
            return;
        }

        if (!isLiveRecordingMap) {
            return;
        }

        if (routeViewMode !== "route") {
            return;
        }

        if (!currentLocation) {
            return;
        }

        const routeLogsForOverview = activeSessionId
            ? displayedSessionRoute?.logs ?? buildRouteLogs(
                  logs.filter(
                      (log) => log.recordingSessionId === activeSessionId,
                  ),
              )
            : [];

        const coordinates = [
            ...routeLogsForOverview.map((log) => ({
                latitude: log.latitude,
                longitude: log.longitude,
            })),
            currentLocation,
        ];

        if (coordinates.length === 0) {
            return;
        }

        const timerId = setTimeout(() => {
            if (coordinates.length === 1) {
                mapRef.current?.animateCamera(
                    {
                        center: getAdjustedMapCenter(coordinates[0]),
                    },
                    {
                        duration: 500,
                    },
                );

                refreshRouteEndpointMarkersAfterMapSettled();

                return;
            }

            mapRef.current?.fitToCoordinates(coordinates, {
                edgePadding: isOwnLiveRecordingMap
                    ? ROUTE_OVERVIEW_EDGE_PADDING
                    : {
                          top: 100,
                          right: 60,
                          bottom: 320,
                          left: 60,
                      },
                animated: true,
            });

            refreshRouteEndpointMarkersAfterMapSettled();
        }, 300);

        return () => {
            clearTimeout(timerId);
        };
    }, [
        displayedSessionRoute,
        hasLoadedMapPreferences,
        mapReady,
        isLiveRecordingMap,
        isOwnLiveRecordingMap,
        routeViewMode,
        currentLocation,
        activeSessionId,
        logs,
        refreshRouteEndpointMarkersAfterMapSettled,
    ]);

    useEffect(() => {
        hasFittedInitialRouteRef.current = false;
    }, [activeSessionId, isLiveRecordingMap]);

    useEffect(() => {
        if (!hasLoadedMapPreferences) {
            return;
        }

        if (!mapReady) {
            return;
        }

        if (!hasLoaded || loading) {
            return;
        }

        if (!activeSessionId) {
            return;
        }

        // 自動記録中は対象外
        if (isLiveRecordingMap) {
            return;
        }

        if (hasFittedInitialRouteRef.current) {
            return;
        }

        const sessionRouteLogs = displayedSessionRoute?.logs ?? buildRouteLogs(
            logs.filter((log) => log.recordingSessionId === activeSessionId),
        );

        const coordinates = sessionRouteLogs.map((log) => ({
            latitude: log.latitude,
            longitude: log.longitude,
        }));

        if (coordinates.length === 0) {
            return;
        }

        hasFittedInitialRouteRef.current = true;

        const timerId = setTimeout(() => {
            if (coordinates.length === 1) {
                mapRef.current?.animateCamera(
                    {
                        center: coordinates[0],
                    },
                    {
                        duration: 500,
                    },
                );
                return;
            }

            mapRef.current?.fitToCoordinates(coordinates, {
                edgePadding: isActivityHistoryMap
                    ? HISTORY_ROUTE_EDGE_PADDING
                    : {
                          top: 80,
                          right: 60,
                          bottom: 360,
                          left: 60,
                      },
                animated: true,
            });
        }, 300);

        return () => {
            clearTimeout(timerId);
        };
    }, [
        displayedSessionRoute,
        hasLoadedMapPreferences,
        routeViewMode,
        mapReady,
        hasLoaded,
        loading,
        activeSessionId,
        isLiveRecordingMap,
        isActivityHistoryMap,
        logs,
    ]);

    useEffect(() => {
        if (!activeSessionId || isSharedCurrentLocationOnlyMap) {
            setRecordingSessionSummary(null);
            return;
        }

        void loadRecordingSessionSummary(activeSessionId);
    }, [
        activeSessionId,
        isSharedCurrentLocationOnlyMap,
        loadRecordingSessionSummary,
    ]);

    useEffect(() => {
        void updateCurrentLocationScreenPoint();
    }, [updateCurrentLocationScreenPoint]);

    useEffect(() => {
        void updateRouteEndpointScreenPoints();
    }, [updateRouteEndpointScreenPoints]);

    useFocusEffect(
        useCallback(() => {
            const stopPolling = isLiveRecordingMap
                ? startMapLogPolling(showLoading => loadLogs(showLoading, true))
                : undefined;
            if (!stopPolling) void loadLogs(true);
            void loadCurrentUserProfileIcon();

            return () => {
                logsRequestGenerationRef.current += 1;
                stopPolling?.();
            };
        }, [loadLogs, loadCurrentUserProfileIcon, isLiveRecordingMap]),
    );

    useEffect(() => {
        if (!shouldShowLiveCurrentLocation || !currentLocation) {
            setCurrentAddress("");
            setAddressLoading(false);
            lastAddressLookupRef.current = null;
            return;
        }

        const now = Date.now();
        const lastLookup = lastAddressLookupRef.current;

        if (lastLookup) {
            const elapsedMs = now - lastLookup.lookedUpAt;
            const movedMeters = calculateDistanceMeters(
                lastLookup.latitude,
                lastLookup.longitude,
                currentLocation.latitude,
                currentLocation.longitude,
            );

            if (
                elapsedMs < ADDRESS_REFRESH_INTERVAL_MS &&
                movedMeters < ADDRESS_REFRESH_DISTANCE_METERS
            ) {
                return;
            }
        }

        let cancelled = false;

        const loadAddress = async () => {
            try {
                setAddressLoading(true);

                const addressText = await getBestAddressText(
                    currentLocation.latitude,
                    currentLocation.longitude,
                );

                if (cancelled) {
                    return;
                }

                setCurrentAddress(addressText);

                lastAddressLookupRef.current = {
                    latitude: currentLocation.latitude,
                    longitude: currentLocation.longitude,
                    lookedUpAt: now,
                };
            } catch (error) {
                console.error("Reverse geocode error:", error);

                if (!cancelled) {
                    setCurrentAddress("住所取得エラー");
                }
            } finally {
                if (!cancelled) {
                    setAddressLoading(false);
                }
            }
        };

        void loadAddress();

        return () => {
            cancelled = true;
        };
    }, [shouldShowLiveCurrentLocation, currentLocation]);

    useEffect(() => {
        if (!shouldShowLiveCurrentLocation) {
            return;
        }

        setCurrentDateTime(new Date());

        const timerId = setInterval(() => {
            setCurrentDateTime(new Date());
        }, 1_000);

        return () => {
            clearInterval(timerId);
        };
    }, [shouldShowLiveCurrentLocation]);

    useEffect(() => {
        console.log("[LocationMapScreen] mounted:", new Date().toISOString());

        return () => {
            console.log(
                "[LocationMapScreen] unmounted:",
                new Date().toISOString(),
            );
        };
    }, []);

    useEffect(() => {
        const unsubscribeBeforeRemove = navigation.addListener(
            "beforeRemove",
            (event) => {
                console.log(
                    "[LocationMapScreen] beforeRemove:",
                    new Date().toISOString(),
                );

                if (isMapVisible) {
                    /*
                     * 戻る操作を一度止め、
                     * Marker単体ではなくMapView全体をReactツリーから外す。
                     */
                    event.preventDefault();

                    console.log(
                        "[LocationMapScreen] Detach MapView before back:",
                        new Date().toISOString(),
                    );

                    setIsMapVisible(false);

                    /*
                     * MapViewを外した更新をReact Native側へ反映してから
                     * 元の戻るアクションを再開する。
                     */
                    setTimeout(() => {
                        console.log(
                            "[LocationMapScreen] Resume back after MapView detach:",
                            new Date().toISOString(),
                        );

                        navigation.dispatch(event.data.action);
                    }, 100);

                    return;
                }
            },
        );

        const unsubscribeTransitionStart = navigation.addListener(
            "transitionStart",
            () => {
                console.log(
                    "[LocationMapScreen] transitionStart:",
                    new Date().toISOString(),
                );
            },
        );

        const unsubscribeTransitionEnd = navigation.addListener(
            "transitionEnd",
            () => {
                console.log(
                    "[LocationMapScreen] transitionEnd:",
                    new Date().toISOString(),
                );
            },
        );

        return () => {
            unsubscribeBeforeRemove();
            unsubscribeTransitionStart();
            unsubscribeTransitionEnd();
        };
    }, [navigation, isMapVisible]);

    /*
     * アクティビティ履歴Guidewayから
     * サンプル地図へ遷移してきた場合だけ、
     * 地図用Guidewayを開始する。
     */
    useEffect(() => {
        if (!startMapTutorial) {
            return;
        }

        /*
         * 固定サンプル以外ではGuidewayを自動起動しない。
         */
        if (!isSampleActivity) {
            return;
        }

        /*
         * 地図画面のUIがまだ描画されていない間は開始しない。
         */
        if (!hasLoaded || loading) {
            return;
        }

        if (!isActivityHistoryMap || isSharedActivityHistory) {
            return;
        }

        if (!isMapVisible) {
            return;
        }

        /*
         * ポイント一覧が開いた状態では
         * Tour targetの配置が変わるため閉じておく。
         */
        setShowLocationLogList(false);
        setSelectedLogId(null);

        /*
         * 新UIではGuideway対象の操作を
         * 右上メニュー内に配置しているため、
         * Tour開始前にメニューを開いておく。
         */
        setShowActivityHistoryMenu(true);

        const timerId = setTimeout(() => {
            navigation.setParams({
                startMapTutorial: false,
            });

            startTour("activity-map-tutorial");
        }, 600);

        return () => {
            clearTimeout(timerId);
        };
    }, [
        startMapTutorial,
        isSampleActivity,
        hasLoaded,
        loading,
        isActivityHistoryMap,
        isSharedActivityHistory,
        isMapVisible,
        navigation,
        startTour,
    ]);

    const visibleLogs = useMemo(() => {
        if (isSharedCurrentLocationOnlyMap) return [];
        if (activeSessionId) return logs.filter(log => log.recordingSessionId === activeSessionId);
        return isLiveRecordingMap ? [] : logs;
    }, [isSharedCurrentLocationOnlyMap, activeSessionId, isLiveRecordingMap, logs]);
    const { routeLogs, routeOmissions } = useMemo(() => {
        if (displayedSessionRoute) return { routeLogs: displayedSessionRoute.logs, routeOmissions: projectionOmissions };
        const routeOmissions = new Map<LocationLogItem, string>();
        const routeLogs = buildRouteLogs(visibleLogs, diagnosticSessionId
            ? (log, reason) => routeOmissions.set(log, reason) : undefined);
        return { routeLogs, routeOmissions };
    }, [displayedSessionRoute, projectionOmissions, visibleLogs, diagnosticSessionId]);
    const routeDistanceMeters = displayedSessionRoute?.distanceMeters ?? (
        activeSessionId && routeLogs.length >= 2
            ? calculateRouteDistanceMeters(routeLogs)
            : null);

    // Prefer the route distance on the live screen and the saved summary in history.
    const activityDistanceMeters = displayedSessionRoute?.distanceMeters ?? (isOwnLiveRecordingMap
        ? (routeDistanceMeters ?? recordingSessionSummary?.distanceMeters ?? 0)
        : typeof recordingSessionSummary?.distanceMeters === "number"
          ? recordingSessionSummary.distanceMeters
          : (routeDistanceMeters ?? 0));

    useEffect(() => {
        if (!diagnosticSessionId || !isFocused) return;
        lastMapDiagnostic.current = null;
        const logState = (event: string, appState = AppState.currentState) =>
            recordRecordingMapDiagnostic(diagnosticSessionId, event, { mapKey: route.key, appState });
        logState("map-focus");
        const subscription = AppState.addEventListener("change", state => logState("app-state", state));
        return () => {
            subscription.remove();
            logState("map-blur");
        };
    }, [diagnosticSessionId, isFocused, route.key]);

    const hasCurrentLocation = currentLocation !== null;
    useEffect(() => {
        if (!diagnosticSessionId || !isFocused) return;
        const lastRouteLog = routeLogs.at(-1);
        const latestAdoptedRecordedAtMs = lastRouteLog ? Date.parse(lastRouteLog.recordedAt) : null;
        const omissions = new Map<string, { count: number; latestRecordedAtMs: number | null }>();
        for (const [log, reason] of routeOmissions) {
            const time = Date.parse(log.recordedAt);
            if (latestAdoptedRecordedAtMs !== null && time < latestAdoptedRecordedAtMs) continue;
            const summary = omissions.get(reason);
            omissions.set(reason, { count: (summary?.count ?? 0) + 1,
                latestRecordedAtMs: Number.isFinite(time) ? Math.max(time, summary?.latestRecordedAtMs ?? time) : summary?.latestRecordedAtMs ?? null });
        }
        const displayState = !hasLoaded || loading || routeEvidence === undefined ? "loading"
            : !visibleLogs.length && !selectedLocation && !hasCurrentLocation ? "no-position" : "route-screen";
        const fields = {
            mapKey: route.key, requestId: appliedLogRequests.current.get(logs) ?? null,
            appliedCount: visibleLogs.length, latestAppliedRecordedAtMs: latestLocationLogTime(visibleLogs),
            displayState, mapReady, isMapVisible, mapLayerMode,
            filter: displayedSessionRoute ? "android-projection" : "legacy",
            projectionFallback, evidenceState: Platform.OS === "ios" ? "not-applicable" : routeEvidence === undefined ? "loading" : routeEvidence ? "usable" : "unavailable",
            latestUsableReceiptAtMs: routeEvidence?.receipts.at(-1)?.recordedAtMs ?? null,
            evidenceStoppedAtMs: routeEvidence?.stoppedAtMs ?? null,
            routePointCount: routeLogs.length, latestAdoptedRecordedAtMs,
            solidEndpointRecordedAtMs: displayState === "route-screen" && isMapVisible && mapLayerMode !== "pixel" && routeLogs.length >= 2
                ? latestAdoptedRecordedAtMs : null,
            displayedDistanceMeters: displayState === "route-screen" ? Math.round(activityDistanceMeters) : null,
            distanceSource: displayedSessionRoute ? "android-projection" : routeDistanceMeters !== null
                ? "route" : typeof recordingSessionSummary?.distanceMeters === "number" ? "session-summary" : "zero",
            hasCurrentLocation,
            omittedAtOrAfterEndpoint: Object.fromEntries(omissions),
        };
        const signature = JSON.stringify(fields);
        if (lastMapDiagnostic.current === signature) return;
        lastMapDiagnostic.current = signature;
        recordRecordingMapDiagnostic(diagnosticSessionId, "map-commit", fields);
    }, [diagnosticSessionId, isFocused, route.key, logs, visibleLogs, hasLoaded, loading, routeEvidence,
        selectedLocation, hasCurrentLocation, mapReady, isMapVisible, mapLayerMode, displayedSessionRoute,
        projectionFallback, routeLogs, routeOmissions, activityDistanceMeters, routeDistanceMeters,
        recordingSessionSummary?.distanceMeters]);

    if (!hasLoaded || loading || routeEvidence === undefined) {
        return (
            <View style={styles.center}>
                <ActivityIndicator />
            </View>
        );
    }

    if (visibleLogs.length === 0 && !selectedLocation && !currentLocation) {
        return (
            <View style={styles.center}>
                <Text>
                    {shouldShowLiveCurrentLocation
                        ? "現在地を取得中です..."
                        : "表示できる位置履歴がありません。"}
                </Text>
            </View>
        );
    }

    const isSelectedMode = selectedLocation !== null;

    /*
     * 編集一覧ではbuildRouteLogs()を使わない。
     *
     * buildRouteLogs()ではGPS飛び値が除外されるため、
     * 削除したい異常地点まで一覧から消えてしまう。
     *
     * visibleLogsをそのまま時刻昇順に並べる。
     */
    const editableLocationLogs = [...visibleLogs].sort(
        (a, b) =>
            new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime(),
    );

    const selectedEditableLog =
        editableLocationLogs.find((log) => log.id === selectedLogId) ?? null;

    const latest =
        routeLogs.length > 0
            ? routeLogs[routeLogs.length - 1]
            : (visibleLogs[0] ?? null);

    const displayLocation =
        selectedLocation ??
        latest ??
        (shouldShowLiveCurrentLocation && currentLocation
            ? {
                  id: "live-current-location",
                  latitude: currentLocation.latitude,
                  longitude: currentLocation.longitude,
                  accuracy: null,
                  recordedAt: new Date().toISOString(),
                  memo: null,
                  recordingSessionId: activeSessionId,
                  recordingSessionName: null,
                  source: "live",
              }
            : null);

    if (!displayLocation) {
        return (
            <View style={styles.center}>
                <Text>
                    {shouldShowLiveCurrentLocation
                        ? "現在地を取得中です..."
                        : "表示できる位置情報がありません。"}
                </Text>
            </View>
        );
    }
    const routeCoordinates = routeLogs.map((log) => ({
        latitude: log.latitude,
        longitude: log.longitude,
    }));

    const latestRecordedLog =
        routeLogs.length > 0 ? routeLogs[routeLogs.length - 1] : null;

    const currentLocationLineCoordinates =
        isLiveRecordingMap &&
        !isSharedCurrentLocationOnlyMap &&
        latestRecordedLog &&
        currentLocation
            ? [
                  {
                      latitude: latestRecordedLog.latitude,
                      longitude: latestRecordedLog.longitude,
                  },
                  currentLocation,
              ]
            : [];

    const fitTargetCoordinates = isSharedCurrentLocationOnlyMap
        ? currentLocation
            ? [currentLocation]
            : []
        : isLiveRecordingMap && currentLocation
          ? [...routeCoordinates, currentLocation]
          : routeCoordinates;

    const showRouteOverview = () => {
        if (fitTargetCoordinates.length === 0) {
            return;
        }

        setRouteViewMode("route");

        if (fitTargetCoordinates.length === 1) {
            mapRef.current?.animateCamera(
                {
                    center: getAdjustedMapCenter(fitTargetCoordinates[0]),
                },
                {
                    duration: 500,
                },
            );
            return;
        }

        mapRef.current?.fitToCoordinates(fitTargetCoordinates, {
            edgePadding: useActivityStyleMap
                ? ROUTE_OVERVIEW_EDGE_PADDING
                : {
                      top: 100,
                      right: 60,
                      bottom: 360,
                      left: 60,
                  },
            animated: true,
        });
    };

    const showCurrentLocation = () => {
        setRouteViewMode("current");

        if (!currentLocation) {
            return;
        }

        /*
         * 「現在地を表示」を押した瞬間は、
         * 追跡設定に関係なく一度現在地へ移動する。
         */
        mapRef.current?.animateToRegion(
            getCurrentLocationRegion(currentLocation),
            500,
        );
    };

    const toggleRouteViewMode = () => {
        if (routeViewMode === "route") {
            showCurrentLocation();
            return;
        }

        showRouteOverview();
    };

    const toggleCurrentLocationTracking = () => {
        setIsCurrentLocationTracking((current) => !current);
    };

    const isRouteFitButtonActive =
        isLiveRecordingMap && routeViewMode === "current";

    const routeFitButtonText =
        routeViewMode === "route" ? "現在地を表示" : "ルート全体を表示";

    const displayDistanceText = displayedSessionRoute
        ? formatDistance(displayedSessionRoute.distanceMeters)
        : typeof recordingSessionSummary?.distanceMeters === "number"
            ? formatDistance(recordingSessionSummary.distanceMeters)
            : routeDistanceMeters !== null
              ? formatDistance(routeDistanceMeters)
              : "集計情報なし";

    const startLog =
        activeSessionId && routeLogs.length > 0 ? routeLogs[0] : null;

    const endLog =
        activeSessionId && !isLiveRecordingMap && routeLogs.length > 1
            ? routeLogs[routeLogs.length - 1]
            : null;

    /*
     * 表示対象セッションのLocationLogを記録元ごとに集計する。
     *
     * 過去データなどsourceが未設定のログは、
     * 従来のforeground記録として扱う。
     */
    const foregroundPointCount = visibleLogs.filter(
        (log) => log.source !== "background",
    ).length;

    const backgroundPointCount = visibleLogs.filter(
        (log) => log.source === "background",
    ).length;

    /*
     * F件数とB件数の合計が必ず総件数と一致するよう、
     * RecordingSession.pointCountではなく取得済みLocationLogから計算する。
     */
    const recordPointCount = foregroundPointCount + backgroundPointCount;

    const displayedPointCount = showPoints
        ? routeLogs.filter(
              (log) => log.id !== startLog?.id && log.id !== endLog?.id,
          ).length
        : 0;

    const sessionStartAt =
        recordingSessionSummary?.recordingSessionId === activeSessionId &&
        recordingSessionSummary?.startedAt
            ? recordingSessionSummary.startedAt
            : activeSessionId && editableLocationLogs.length > 0
              ? editableLocationLogs[0].recordedAt
              : null;

    const sessionEndAt =
        !isOwnLiveRecordingMap &&
        recordingSessionSummary?.recordingSessionId === activeSessionId &&
        recordingSessionSummary?.endedAt
            ? recordingSessionSummary.endedAt
            : activeSessionId && editableLocationLogs.length > 0
            ? editableLocationLogs[editableLocationLogs.length - 1].recordedAt
            : null;

    const savedDistanceComparison = canCompareDistances && isActivityHistoryMap && displayedSessionRoute
        ? changedRecordingMapDistance(
              recordingSessionSummary?.recordingSessionId === activeSessionId
                  ? recordingSessionSummary.distanceMeters
                  : calculateRouteDistanceMeters(buildRouteLogs(visibleLogs)),
              displayedSessionRoute.distanceMeters,
          )
        : null;
    const distanceComparisonLabel = savedDistanceComparison
        ? `変更前 ${savedDistanceComparison.before.toLocaleString("ja-JP")} m ／ 変更後 ${savedDistanceComparison.after.toLocaleString("ja-JP")} m`
        : null;

    const activityDistanceMetersText = Math.round(
        activityDistanceMeters,
    ).toLocaleString("ja-JP");

    /*
     * 履歴:
     *   開始地点 → 最終地点
     *
     * 自動記録中:
     *   開始地点 → 現在時刻
     */
    const activityEndTime = isOwnLiveRecordingMap
        ? currentDateTime
        : sessionEndAt
          ? new Date(sessionEndAt)
          : null;

    const activityDurationSeconds =
        sessionStartAt && activityEndTime
            ? Math.max(
                  0,
                  Math.floor(
                      (activityEndTime.getTime() -
                          new Date(sessionStartAt).getTime()) /
                          1000,
                  ),
              )
            : 0;

    const activityDurationText = formatDurationHms(activityDurationSeconds);

    const activityCalories =
        currentUserWeightKg !== null
            ? estimateCalories(
                  activityDistanceMeters,
                  activityDurationSeconds,
                  currentUserWeightKg,
              )
            : null;

    const activityAverageSpeedKmh =
        activityDurationSeconds > 0
            ? (activityDistanceMeters / activityDurationSeconds) * 3.6
            : 0;

    const activityAverageSpeedText =
        activityAverageSpeedKmh > 0 ? activityAverageSpeedKmh.toFixed(1) : "-";

    const activityHeaderTitleText = (() => {
        const sessionName =
            recordingSessionSummary?.recordingSessionName?.trim();

        if (sessionName) {
            return sessionName.length > 20
                ? `${sessionName.slice(0, 20)}...`
                : sessionName;
        }

        return sessionStartAt
            ? formatActivityHeaderDateTime(sessionStartAt)
            : "";
    })();

    const liveRecordingPeriodText =
        isLiveRecordingMap && sessionStartAt
            ? formatPeriod(sessionStartAt, currentDateTime.toISOString())
            : null;

    const shouldShowSessionPeriod =
        isSelectedMode &&
        Boolean(activeSessionId) &&
        !isLiveRecordingMap &&
        Boolean(sessionStartAt) &&
        Boolean(sessionEndAt);

    const displayDateTimeText =
        shouldShowSessionPeriod && sessionStartAt && sessionEndAt
            ? formatPeriod(sessionStartAt, sessionEndAt)
            : formatDateTime(displayLocation.recordedAt);

    const adjustedInitialCenter = getAdjustedMapCenter(displayLocation);

    const isPixelMapLayer = mapLayerMode === "pixel";

    const selectedMapType = isPixelMapLayer
        ? "none"
        : mapLayerMode === "satellite"
          ? "satellite"
          : "standard";

    const selectedCustomMapStyle =
        mapLayerMode === "retro" ? retroMapStyle : [];

    return (
        <View style={styles.container}>
            <StatusBar
                style={useActivityStyleMap ? "light" : "dark"}
                hidden={false}
                backgroundColor={useActivityStyleMap ? "#06395f" : "#ffffff"}
                translucent={false}
            />

            {isPixelMapLayer ? (
                <View style={styles.pixelMapUnderConstruction}>
                    <Text style={styles.pixelMapUnderConstructionIcon}>🚧</Text>

                    <Text style={styles.pixelMapUnderConstructionTitle}>
                        ドット絵風マップは工事中です
                    </Text>

                    <Text style={styles.pixelMapUnderConstructionText}>
                        現在準備中です。
                        {"\n"}
                        今後のアップデートで提供予定です。
                    </Text>
                </View>
            ) : isMapVisible ? (
                <MapView
                    ref={mapRef}
                    provider={
                        Platform.OS === "android" ? PROVIDER_GOOGLE : undefined
                    }
                    style={styles.map}
                    mapType={selectedMapType}
                    customMapStyle={selectedCustomMapStyle}
                    onMapReady={() => setMapReady(true)}
                    onRegionChangeComplete={() => {
                        void updateCurrentLocationScreenPoint();
                        void updateRouteEndpointScreenPoints();
                    }}
                    initialRegion={{
                        latitude: adjustedInitialCenter.latitude,
                        longitude: adjustedInitialCenter.longitude,
                        latitudeDelta: DEFAULT_LATITUDE_DELTA,
                        longitudeDelta: DEFAULT_LONGITUDE_DELTA,
                    }}
                >
                    {!isSharedCurrentLocationOnlyMap &&
                        routeCoordinates.length >= 2 && (
                            <Polyline
                                coordinates={routeCoordinates}
                                strokeColor="#22C7B8"
                                strokeWidth={7}
                                lineCap="round"
                                lineJoin="round"
                            />
                        )}

                    {!isSharedCurrentLocationOnlyMap &&
                        currentLocationLineCoordinates.length === 2 && (
                            <Polyline
                                coordinates={currentLocationLineCoordinates}
                                strokeColor="#22C7B8"
                                strokeWidth={6}
                                lineDashPattern={[8, 6]}
                                lineCap="round"
                            />
                        )}

                    {!isSharedCurrentLocationOnlyMap &&
                        showPoints &&
                        routeLogs.map((log) => {
                            const isSelected = selectedLocation?.id === log.id;
                            const isStartOrEnd =
                                log.id === startLog?.id ||
                                log.id === endLog?.id;

                            if (isStartOrEnd) {
                                return null;
                            }

                            return (
                                <Marker
                                    key={log.id}
                                    coordinate={{
                                        latitude: log.latitude,
                                        longitude: log.longitude,
                                    }}
                                    title={
                                        isSelected ? "記録サマリー" : "記録地点"
                                    }
                                    description={buildMarkerDescription(log)}
                                    anchor={{ x: 0.5, y: 0.5 }}
                                    centerOffset={{ x: 0, y: 0 }}
                                    zIndex={10}
                                >
                                    <View
                                        collapsable={false}
                                        style={styles.pointMarkerContainer}
                                    >
                                        <View
                                            collapsable={false}
                                            style={[
                                                styles.logPointMarker,

                                                log.source === "background"
                                                    ? styles.backgroundLogPointMarker
                                                    : styles.foregroundLogPointMarker,

                                                isSelected &&
                                                    styles.selectedPointMarker,
                                            ]}
                                        />
                                    </View>
                                </Marker>
                            );
                        })}

                    {!isSharedCurrentLocationOnlyMap &&
                        showPoints &&
                        selectedLocation &&
                        !routeLogs.some(
                            (log) => log.id === selectedLocation.id,
                        ) && (
                            <Marker
                                coordinate={{
                                    latitude: selectedLocation.latitude,
                                    longitude: selectedLocation.longitude,
                                }}
                                title="記録サマリー"
                                description={buildMarkerDescription(
                                    selectedLocation,
                                )}
                                anchor={{ x: 0.5, y: 0.5 }}
                            >
                                <View
                                    style={[
                                        styles.logPointMarker,

                                        selectedLocation.source === "background"
                                            ? styles.backgroundLogPointMarker
                                            : styles.foregroundLogPointMarker,

                                        styles.selectedPointMarker,
                                    ]}
                                />
                            </Marker>
                        )}
                    {isActivityHistoryMap && selectedEditableLog && (
                        <Marker
                            coordinate={{
                                latitude: selectedEditableLog.latitude,
                                longitude: selectedEditableLog.longitude,
                            }}
                            title="選択中の記録地点"
                            description={buildMarkerDescription(
                                selectedEditableLog,
                            )}
                            anchor={{ x: 0.5, y: 0.5 }}
                            centerOffset={{ x: 0, y: 0 }}
                            zIndex={300}
                        >
                            <View
                                collapsable={false}
                                style={styles.selectedLocationMarkerContainer}
                            >
                                <View
                                    collapsable={false}
                                    style={styles.selectedLocationMarker}
                                >
                                    <View
                                        style={
                                            styles.selectedLocationMarkerCenter
                                        }
                                    />
                                </View>
                            </View>
                        </Marker>
                    )}
                </MapView>
            ) : (
                <View style={styles.map} />
            )}

            {useActivityStyleMap && !showLocationLogList && (
                <View
                    style={[
                        styles.activityHistoryHeader,
                        {
                            paddingTop: Math.max(insets.top, 8),
                        },
                    ]}
                >
                    <Pressable
                        style={styles.activityHistoryHeaderButton}
                        onPress={() => navigation.goBack()}
                    >
                        <Text style={styles.activityHistoryBackText}>‹</Text>
                    </Pressable>

                    <Text
                        style={styles.activityHistoryHeaderTitle}
                        numberOfLines={1}
                    >
                        {isOwnLiveRecordingMap
                            ? formatCurrentDateTime(currentDateTime)
                            : isSharedCurrentLocationOnlyMap
                              ? "共有中の現在地"
                              : isSharedLiveLocationMap
                                ? formatCurrentDateTime(currentDateTime)
                                : activityHeaderTitleText}
                    </Text>

                    <Pressable
                        style={styles.activityHistoryHeaderButton}
                        onPress={() => {
                            setShowActivityHistoryMenu((current) => !current);
                        }}
                    >
                        <Text style={styles.activityHistoryMenuIcon}>•••</Text>
                    </Pressable>
                </View>
            )}

            {useActivityStyleMap && !showLocationLogList && (
                <View
                    style={[
                        styles.activityHistorySummaryCard,
                        {
                            paddingBottom: Math.max(insets.bottom + 8, 16),
                        },
                    ]}
                >
                    {isSharedCurrentLocationOnlyMap ? (
                        <View style={styles.sharedCurrentLocationSummary}>
                            <View style={styles.sharedCurrentLocationTitleRow}>
                                <MaterialCommunityIcons
                                    name="map-marker-account-outline"
                                    size={30}
                                    color="#06395f"
                                />

                                <View
                                    style={
                                        styles.sharedCurrentLocationTitleColumn
                                    }
                                >
                                    <Text
                                        style={
                                            styles.sharedCurrentLocationTitle
                                        }
                                    >
                                        共有中の現在地
                                    </Text>

                                    <Text
                                        style={
                                            styles.sharedCurrentLocationAddress
                                        }
                                        numberOfLines={2}
                                    >
                                        {addressLoading
                                            ? "住所を取得中..."
                                            : currentAddress || "住所情報なし"}
                                    </Text>
                                </View>
                            </View>

                            <View style={styles.sharedCurrentLocationStatusRow}>
                                <MaterialCommunityIcons
                                    name="access-point"
                                    size={20}
                                    color="#12b8aa"
                                />

                                <Text
                                    style={
                                        styles.sharedCurrentLocationStatusText
                                    }
                                >
                                    現在地をリアルタイム共有中
                                </Text>
                            </View>
                        </View>
                    ) : (
                        <>
                            <View style={styles.activityDistanceRow}>
                                <MaterialCommunityIcons
                                    name="run"
                                    size={34}
                                    color="#06395f"
                                />

                                <Text style={styles.activityDistanceValue}>
                                    {activityDistanceMetersText}
                                    <Text style={styles.activityDistanceUnit}>
                                        {" "}
                                        m
                                    </Text>
                                </Text>
                            </View>

                            {distanceComparisonLabel && (
                                <Text style={styles.activityDistanceComparison}>
                                    {distanceComparisonLabel}
                                </Text>
                            )}
                            <View style={styles.activityStatsDivider} />

                            <View style={styles.activityStatsRow}>
                                <View style={styles.activityStatItem}>
                                    <MaterialCommunityIcons
                                        name="clock-outline"
                                        size={28}
                                        color="#06395f"
                                    />

                                    <Text style={styles.activityStatValue}>
                                        {activityDurationText}
                                    </Text>

                                    <Text style={styles.activityStatLabel}>
                                        時間
                                    </Text>
                                </View>

                                <View
                                    style={styles.activityStatVerticalDivider}
                                />

                                <View style={styles.activityStatItem}>
                                    <MaterialCommunityIcons
                                        name="fire"
                                        size={27}
                                        color="#06395f"
                                    />

                                    <Text style={styles.activityStatValue}>
                                        {activityCalories ?? "-"}
                                    </Text>

                                    <Text style={styles.activityStatLabel}>
                                        kcal
                                    </Text>
                                </View>

                                <View
                                    style={styles.activityStatVerticalDivider}
                                />

                                <View style={styles.activityStatItem}>
                                    <MaterialCommunityIcons
                                        name="speedometer"
                                        size={28}
                                        color="#06395f"
                                    />

                                    <Text style={styles.activityStatValue}>
                                        {activityAverageSpeedText}
                                    </Text>

                                    <Text style={styles.activityStatLabel}>
                                        平均速度 (km/h)
                                    </Text>
                                </View>
                            </View>
                        </>
                    )}
                </View>
            )}

            {useActivityStyleMap &&
                !showLocationLogList &&
                showActivityHistoryMenu && (
                    <>
                        <Pressable
                            style={styles.activityHistoryMenuBackdrop}
                            onPress={() => {
                                setShowActivityHistoryMenu(false);
                            }}
                        />

                        <View
                            style={[
                                styles.activityHistoryMenu,
                                {
                                    top: Math.max(insets.top, 8) + 54,
                                },
                            ]}
                        >
                            {/* 地図表示 */}
                            <View
                                ref={activityMapLayerTourRef}
                                collapsable={false}
                                style={styles.activityHistoryMapLayerSection}
                            >
                                <Text
                                    style={styles.activityHistoryMapLayerTitle}
                                >
                                    地図表示
                                </Text>

                                <View style={styles.activityHistoryMapLayerRow}>
                                    {MAP_LAYER_OPTIONS.map((option) => {
                                        const isActive =
                                            mapLayerMode === option.value;

                                        return (
                                            <Pressable
                                                key={option.value}
                                                style={({ pressed }) => [
                                                    styles.activityHistoryMapLayerButton,
                                                    isActive &&
                                                        styles.activityHistoryMapLayerButtonActive,
                                                    pressed &&
                                                        styles.activityHistoryMapLayerButtonPressed,
                                                ]}
                                                onPress={() => {
                                                    setMapLayerMode(
                                                        option.value,
                                                    );
                                                }}
                                            >
                                                <Text
                                                    style={[
                                                        styles.activityHistoryMapLayerButtonText,
                                                        isActive &&
                                                            styles.activityHistoryMapLayerButtonTextActive,
                                                    ]}
                                                >
                                                    {option.label}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            </View>

                            {/* 記録ポイント一覧 */}
                            {isActivityHistoryMap &&
                                !isSharedActivityHistory && (
                                    <Pressable
                                        ref={activityMapLogListTourRef}
                                        collapsable={false}
                                        style={({ pressed }) => [
                                            styles.activityHistoryMenuItem,
                                            pressed &&
                                                styles.activityHistoryMenuItemPressed,
                                        ]}
                                        onPress={() => {
                                            setShowActivityHistoryMenu(false);
                                            setShowLocationLogList(true);
                                        }}
                                    >
                                        <View
                                            style={
                                                styles.activityHistoryMenuItemRow
                                            }
                                        >
                                            <Text
                                                style={
                                                    styles.activityHistoryMenuItemText
                                                }
                                            >
                                                記録ポイント一覧を見る
                                            </Text>

                                            <Text
                                                style={
                                                    styles.activityHistoryMenuItemCount
                                                }
                                            >
                                                {editableLocationLogs.length}件
                                            </Text>
                                        </View>
                                    </Pressable>
                                )}

                            {/* 記録ポイント表示 */}
                            <Pressable
                                ref={activityMapPointsTourRef}
                                collapsable={false}
                                style={({ pressed }) => [
                                    styles.activityHistoryMenuItem,
                                    pressed &&
                                        styles.activityHistoryMenuItemPressed,
                                ]}
                                onPress={() => {
                                    setShowPoints((current) => !current);
                                    setShowActivityHistoryMenu(false);
                                }}
                            >
                                <Text
                                    style={styles.activityHistoryMenuItemText}
                                >
                                    {showPoints
                                        ? "記録ポイントを非表示"
                                        : "記録ポイントを表示"}
                                </Text>
                            </Pressable>

                            {/* ルート表示 */}
                            <Pressable
                                ref={activityMapRouteTourRef}
                                collapsable={false}
                                style={({ pressed }) => [
                                    styles.activityHistoryMenuItem,
                                    pressed &&
                                        styles.activityHistoryMenuItemPressed,
                                ]}
                                onPress={() => {
                                    if (isOwnLiveRecordingMap) {
                                        toggleRouteViewMode();
                                    } else {
                                        showRouteOverview();
                                    }

                                    setShowActivityHistoryMenu(false);
                                }}
                            >
                                <Text
                                    style={styles.activityHistoryMenuItemText}
                                >
                                    {isOwnLiveRecordingMap
                                        ? routeFitButtonText
                                        : "ルート全体を表示"}
                                </Text>
                            </Pressable>

                            {/* 現在地追跡 */}
                            {isOwnLiveRecordingMap &&
                                routeViewMode === "current" && (
                                    <Pressable
                                        style={({ pressed }) => [
                                            styles.activityHistoryMenuItem,
                                            pressed &&
                                                styles.activityHistoryMenuItemPressed,
                                        ]}
                                        onPress={() => {
                                            toggleCurrentLocationTracking();
                                            setShowActivityHistoryMenu(false);
                                        }}
                                    >
                                        <Text
                                            style={
                                                styles.activityHistoryMenuItemText
                                            }
                                        >
                                            {isCurrentLocationTracking
                                                ? "追跡しない"
                                                : "追跡する"}
                                        </Text>
                                    </Pressable>
                                )}
                        </View>
                    </>
                )}

            {!isPixelMapLayer && startLocationScreenPoint && (
                <View
                    pointerEvents="none"
                    style={[
                        styles.routeEndpointOverlayMarker,
                        {
                            left:
                                startLocationScreenPoint.x -
                                ROUTE_ENDPOINT_MARKER_SIZE / 2,
                            top:
                                startLocationScreenPoint.y -
                                ROUTE_ENDPOINT_MARKER_SIZE *
                                    ROUTE_ENDPOINT_MARKER_ANCHOR_Y +
                                ROUTE_ENDPOINT_MARKER_VERTICAL_OFFSET,
                        },
                    ]}
                >
                    <Image
                        source={START_PIN_IMAGE}
                        style={styles.routeEndpointOverlayMarkerImage}
                        resizeMode="contain"
                        fadeDuration={0}
                    />
                </View>
            )}

            {!isPixelMapLayer && endLocationScreenPoint && (
                <View
                    pointerEvents="none"
                    style={[
                        styles.routeEndpointOverlayMarker,
                        {
                            left:
                                endLocationScreenPoint.x -
                                ROUTE_ENDPOINT_MARKER_SIZE / 2,
                            top:
                                endLocationScreenPoint.y -
                                ROUTE_ENDPOINT_MARKER_SIZE *
                                    ROUTE_ENDPOINT_MARKER_ANCHOR_Y +
                                ROUTE_ENDPOINT_MARKER_VERTICAL_OFFSET,
                        },
                    ]}
                >
                    <Image
                        source={GOAL_PIN_IMAGE}
                        style={styles.routeEndpointOverlayMarkerImage}
                        resizeMode="contain"
                        fadeDuration={0}
                    />
                </View>
            )}

            {!isPixelMapLayer &&
                shouldShowLiveCurrentLocation &&
                currentLocationScreenPoint && (
                    <Animated.View
                        pointerEvents="none"
                        style={[
                            styles.currentUserOverlayMarker,
                            {
                                left: currentLocationScreenPoint.x - 35,
                                top: currentLocationScreenPoint.y - 35,
                                opacity: currentLocationOpacity,
                            },
                        ]}
                    >
                        {currentUserIconUrl ? (
                            <Image
                                source={{ uri: currentUserIconUrl }}
                                style={styles.currentUserOverlayMarkerImage}
                                resizeMode="cover"
                                fadeDuration={0}
                            />
                        ) : (
                            <View
                                style={styles.currentUserOverlayMarkerFallback}
                            >
                                <Text
                                    style={
                                        styles.currentUserOverlayMarkerFallbackText
                                    }
                                >
                                    自
                                </Text>
                            </View>
                        )}
                    </Animated.View>
                )}

            {!isPixelMapLayer &&
                shouldShowLiveCurrentLocation &&
                currentLocationScreenPoint && (
                    <View
                        pointerEvents="none"
                        style={[
                            styles.currentAddressBubble,
                            {
                                left: Math.max(
                                    currentLocationScreenPoint.x - 120,
                                    16,
                                ),
                                top: Math.max(
                                    currentLocationScreenPoint.y - 105,
                                    16,
                                ),
                            },
                        ]}
                    >
                        <Text style={styles.currentAddressBubbleTitle}>
                            現在地
                        </Text>
                        <Text
                            style={styles.currentAddressBubbleText}
                            numberOfLines={2}
                        >
                            {addressLoading
                                ? "住所を取得中..."
                                : currentAddress || "住所未取得"}
                        </Text>
                        <View style={styles.currentAddressBubbleArrow} />
                    </View>
                )}

            {!showLocationLogList && !useActivityStyleMap && (
                <View style={styles.infoBox}>
                    <Text style={styles.infoTitle}>
                        {isSharedCurrentLocationOnlyMap
                            ? "共有中の現在地"
                            : recordingSessionSummary?.recordingSessionName?.trim()
                              ? recordingSessionSummary.recordingSessionName.trim()
                              : "アクティビティ記録"}
                    </Text>

                    {isSharedCurrentLocationOnlyMap ? (
                        <>
                            <Text style={styles.infoText}>
                                日時: {displayDateTimeText}
                            </Text>
                            <Text style={styles.infoText}>
                                ルート記録: なし
                            </Text>
                        </>
                    ) : (
                        <>
                            {recordingSessionSummary ? (
                                <>
                                    <Text style={styles.infoText}>
                                        期間:{" "}
                                        {formatPeriod(
                                            recordingSessionSummary.startedAt,
                                            recordingSessionSummary.endedAt,
                                        )}
                                    </Text>
                                    <Text style={styles.infoText}>
                                        距離: {displayDistanceText}
                                    </Text>
                                </>
                            ) : isSelectedMode ? (
                                <>
                                    <Text style={styles.infoText}>
                                        {shouldShowSessionPeriod
                                            ? "期間: "
                                            : "日時: "}
                                        {displayDateTimeText}
                                    </Text>
                                    <Text style={styles.infoText}>
                                        距離: {displayDistanceText}
                                    </Text>
                                </>
                            ) : (
                                <View
                                    style={[
                                        styles.latestInfoRow,
                                        isLiveRecordingMap &&
                                            styles.liveRecordingInfoColumn,
                                    ]}
                                >
                                    <Text
                                        style={[
                                            styles.infoText,
                                            !isLiveRecordingMap &&
                                                styles.latestInfoText,
                                        ]}
                                    >
                                        {isLiveRecordingMap
                                            ? "期間: "
                                            : "日時: "}
                                        {isLiveRecordingMap &&
                                        liveRecordingPeriodText
                                            ? liveRecordingPeriodText
                                            : displayDateTimeText}
                                    </Text>

                                    <Text
                                        style={[
                                            styles.infoText,
                                            !isLiveRecordingMap &&
                                                styles.latestInfoText,
                                        ]}
                                    >
                                        距離: {displayDistanceText}
                                    </Text>
                                </View>
                            )}

                            <View style={styles.pointCountColumn}>
                                <Text
                                    style={[
                                        styles.infoText,
                                        styles.pointCountText,
                                    ]}
                                >
                                    記録ポイント: {recordPointCount}件（F:{" "}
                                    {foregroundPointCount}
                                    件、B: {backgroundPointCount}件）
                                </Text>

                                <Text
                                    style={[
                                        styles.infoText,
                                        styles.pointCountText,
                                    ]}
                                >
                                    表示ポイント: {displayedPointCount}件
                                </Text>
                            </View>
                        </>
                    )}
                    {/*
                <Text style={styles.infoText}>
                    緯度: {displayLocation.latitude.toFixed(6)}
                </Text>

                <Text style={styles.infoText}>
                    経度: {displayLocation.longitude.toFixed(6)}
                </Text>

                <Text style={styles.infoText}>
                    精度:{" "}
                    {displayLocation.accuracy !== null &&
                    displayLocation.accuracy !== undefined
                        ? `${Math.round(displayLocation.accuracy)}m`
                        : "不明"}
                </Text>
                */}
                    {!isSharedCurrentLocationOnlyMap &&
                        !isSelectedMode &&
                        shouldShowRecordingSettings && (
                            <View style={styles.recordingSettingRow}>
                                <View style={styles.recordingSettingBadge}>
                                    <Text
                                        style={styles.recordingSettingBadgeText}
                                    >
                                        頻度: {recordingIntervalSeconds}秒 /
                                        距離: {recordingDistanceMeters}m
                                    </Text>
                                </View>
                            </View>
                        )}

                    <View style={styles.mapLayerRow}>
                        {MAP_LAYER_OPTIONS.map((option) => {
                            const isActive = mapLayerMode === option.value;

                            return (
                                <Pressable
                                    key={option.value}
                                    style={({ pressed }) => [
                                        styles.mapLayerButton,
                                        isActive && styles.mapLayerButtonActive,
                                        pressed && styles.mapLayerButtonPressed,
                                    ]}
                                    onPress={() =>
                                        setMapLayerMode(option.value)
                                    }
                                >
                                    <Text
                                        style={[
                                            styles.mapLayerButtonText,
                                            isActive &&
                                                styles.mapLayerButtonTextActive,
                                        ]}
                                    >
                                        {option.label}
                                    </Text>
                                </Pressable>
                            );
                        })}
                    </View>

                    {!isSharedCurrentLocationOnlyMap && (
                        <View style={styles.mapActionButtonRow}>
                            <Pressable
                                style={({ pressed }) => [
                                    styles.mapActionButton,
                                    pressed && styles.mapActionButtonPressed,
                                ]}
                                onPress={() =>
                                    setShowPoints((current) => !current)
                                }
                            >
                                <Text style={styles.mapActionButtonText}>
                                    ポイント表示: {showPoints ? "OFF" : "ON"}
                                </Text>
                            </Pressable>

                            <Pressable
                                style={({ pressed }) => [
                                    styles.mapActionButton,

                                    isRouteFitButtonActive &&
                                        !isActivityHistoryMap &&
                                        styles.mapActionButtonActive,

                                    pressed &&
                                        !isActivityHistoryMap &&
                                        styles.mapActionButtonPressed,

                                    isActivityHistoryMap &&
                                        styles.mapActionButtonDisabled,
                                ]}
                                onPress={toggleRouteViewMode}
                                disabled={isActivityHistoryMap}
                            >
                                <Text
                                    style={[
                                        styles.mapActionButtonText,

                                        isRouteFitButtonActive &&
                                            !isActivityHistoryMap &&
                                            styles.mapActionButtonTextActive,

                                        isActivityHistoryMap &&
                                            styles.mapActionButtonTextDisabled,
                                    ]}
                                    numberOfLines={1}
                                    adjustsFontSizeToFit
                                >
                                    {isActivityHistoryMap
                                        ? "ルート全体を表示"
                                        : routeFitButtonText}
                                </Text>
                            </Pressable>
                        </View>
                    )}
                </View>
            )}

            {useActivityStyleMap && !showLocationLogList && (
                <View
                    style={[
                        styles.activityHistorySummaryCard,
                        {
                            paddingBottom: Math.max(insets.bottom + 8, 16),
                        },
                    ]}
                >
                    <View style={styles.activityDistanceRow}>
                        <MaterialCommunityIcons
                            name="run"
                            size={34}
                            color="#06395f"
                        />

                        <Text style={styles.activityDistanceValue}>
                            {activityDistanceMetersText}
                            <Text style={styles.activityDistanceUnit}> m</Text>
                        </Text>
                    </View>

                    {distanceComparisonLabel && (
                        <Text style={styles.activityDistanceComparison}>
                            {distanceComparisonLabel}
                        </Text>
                    )}
                    <View style={styles.activityStatsDivider} />

                    <View style={styles.activityStatsRow}>
                        <View style={styles.activityStatItem}>
                            <MaterialCommunityIcons
                                name="clock-outline"
                                size={28}
                                color="#06395f"
                            />

                            <Text style={styles.activityStatValue}>
                                {activityDurationText}
                            </Text>

                            <Text style={styles.activityStatLabel}>時間</Text>
                        </View>

                        <View style={styles.activityStatVerticalDivider} />

                        <View style={styles.activityStatItem}>
                            <MaterialCommunityIcons
                                name="fire"
                                size={27}
                                color="#06395f"
                            />

                            <Text style={styles.activityStatValue}>
                                {activityCalories ?? "-"}
                            </Text>

                            <Text style={styles.activityStatLabel}>kcal</Text>
                        </View>

                        <View style={styles.activityStatVerticalDivider} />

                        <View style={styles.activityStatItem}>
                            <MaterialCommunityIcons
                                name="speedometer"
                                size={28}
                                color="#06395f"
                            />

                            <Text style={styles.activityStatValue}>
                                {activityAverageSpeedText}
                            </Text>

                            <Text style={styles.activityStatLabel}>
                                平均速度 (km/h)
                            </Text>
                        </View>
                    </View>
                </View>
            )}

            {/* ネイティブのModalで、地図上のスタート・ゴールより前面に描画する */}
            <Modal
                visible={showLocationLogList && isActivityHistoryMap && !isSharedActivityHistory}
                transparent
                animationType="none"
                statusBarTranslucent={false}
                onRequestClose={() => {
                    setShowLocationLogList(false);
                    setSelectedLogId(null);
                }}
            >
                <View style={styles.locationLogListModalContainer} pointerEvents="box-none">
                    <View
                        style={[
                            styles.locationLogListPanel,
                            {
                                bottom: Math.max(insets.bottom + 8, 16),
                            },
                        ]}
                    >
                        <View style={styles.locationLogListHeader}>
                            <View style={styles.locationLogListHeading}>
                                <Text style={styles.locationLogListTitle}>
                                    記録ポイント一覧
                                </Text>

                                <Text style={styles.locationLogListSubTitle}>
                                    {editableLocationLogs.length}件 · 経過時間・距離は前のポイントから
                                </Text>
                            </View>

                            <Pressable
                                style={styles.locationLogListCloseButton}
                                onPress={() => {
                                    setShowLocationLogList(false);
                                    setSelectedLogId(null);
                                    showRouteOverview();
                                }}
                            >
                                <Text
                                    style={
                                        styles.locationLogListCloseButtonText
                                    }
                                >
                                    閉じる
                                </Text>
                            </Pressable>
                        </View>

                        <View style={styles.locationLogTable}>
                            <View style={styles.locationLogListColumnHeader}>
                                <Text style={styles.locationLogNoHeader} numberOfLines={1} adjustsFontSizeToFit>No.</Text>
                                <Text style={styles.locationLogTimeHeader} numberOfLines={1} adjustsFontSizeToFit>
                                    時刻
                                </Text>
                                <Text style={styles.locationLogElapsedHeader} numberOfLines={1} adjustsFontSizeToFit>
                                    経過時間
                                </Text>
                                <Text style={styles.locationLogDistanceHeader} numberOfLines={1} adjustsFontSizeToFit>
                                    距離
                                </Text>
                                <Text style={styles.locationLogSourceHeader} numberOfLines={1} adjustsFontSizeToFit>
                                    取得元
                                </Text>
                                <Text style={styles.locationLogAccuracyHeader} numberOfLines={1} adjustsFontSizeToFit>
                                    精度
                                </Text>
                                <View style={styles.locationLogDeleteHeaderSpace} />
                            </View>

                            <FlatList
                                style={styles.locationLogFlatList}
                                data={editableLocationLogs}
                                keyExtractor={(item) => item.id}
                                extraData={{
                                    selectedLogId,
                                    deletingLogId,
                                }}
                                renderItem={({ item, index }) => {
                                    const isSelected = item.id === selectedLogId;
                                    // 経路補正の採否に関係なく、一覧の直前の原本ポイントと比較する。
                                    const previousPoint = editableLocationLogs[index - 1];
                                    const distanceMeters = previousPoint
                                        ? calculateDistanceMeters(
                                              previousPoint.latitude,
                                              previousPoint.longitude,
                                              item.latitude,
                                              item.longitude,
                                          )
                                        : null;
                                    const distanceText =
                                        distanceMeters !== null && Number.isFinite(distanceMeters)
                                            ? `${distanceMeters.toFixed(1)}m`
                                            : "—";

                                    const sourceText =
                                        item.source === "background" ? "B" : "F";

                                    const sourceDetail =
                                        item.source === "background"
                                            ? "Background"
                                            : "Foreground";

                                    const accuracyText =
                                        item.accuracy !== null &&
                                        item.accuracy !== undefined
                                            ? `${Number(item.accuracy).toFixed(1)}m`
                                            : "-";

                                    const isLowAccuracy =
                                        typeof item.accuracy === "number" &&
                                        item.accuracy >= 100;

                                    return (
                                        <Pressable
                                            style={[
                                                styles.locationLogListItem,
                                                isSelected &&
                                                    styles.locationLogListItemSelected,
                                            ]}
                                            onPress={() =>
                                                handleSelectLocationLog(item)
                                            }
                                        >
                                            <Text style={styles.locationLogNo} numberOfLines={1} adjustsFontSizeToFit>
                                                {index + 1}
                                            </Text>

                                            <Text style={styles.locationLogTime} numberOfLines={1} adjustsFontSizeToFit>
                                                {formatTimeWithSeconds(
                                                    item.recordedAt,
                                                )}
                                            </Text>

                                            <Text
                                                style={styles.locationLogElapsed}
                                                numberOfLines={1}
                                                adjustsFontSizeToFit
                                                accessibilityLabel="前のポイントからの経過時間"
                                            >
                                                {formatPointElapsedTime(previousPoint?.recordedAt, item.recordedAt)}
                                            </Text>

                                            <Text
                                                style={styles.locationLogDistance}
                                                numberOfLines={1}
                                                adjustsFontSizeToFit
                                                accessibilityLabel={`前のポイントからの距離 ${distanceText}`}
                                            >
                                                {distanceText}
                                            </Text>

                                            <View style={styles.locationLogSourceColumn}>
                                                <Text
                                                    style={[
                                                        styles.locationLogSourceBadge,
                                                        item.source === "background"
                                                            ? styles.locationLogSourceBackground
                                                            : styles.locationLogSourceForeground,
                                                    ]}
                                                >
                                                    {sourceText}
                                                </Text>

                                                <Text
                                                    style={
                                                        styles.locationLogSourceText
                                                    }
                                                    numberOfLines={1}
                                                    adjustsFontSizeToFit
                                                >
                                                    {sourceDetail}
                                                </Text>
                                            </View>

                                            <Text
                                                style={[
                                                    styles.locationLogAccuracy,
                                                    isLowAccuracy &&
                                                        styles.locationLogAccuracyWarning,
                                                ]}
                                                numberOfLines={1}
                                                adjustsFontSizeToFit
                                            >
                                                {accuracyText}
                                            </Text>

                                            {!isSampleActivity && (
                                                <Pressable
                                                    style={[
                                                        styles.locationLogDeleteButton,
                                                        deletingLogId === item.id &&
                                                            styles.locationLogDeleteButtonDisabled,
                                                    ]}
                                                    disabled={
                                                        deletingLogId === item.id
                                                    }
                                                    onPress={(event) => {
                                                        event.stopPropagation();

                                                        handleDeleteLocationLog(
                                                            item,
                                                        );
                                                    }}
                                                >
                                                    <Text
                                                        style={
                                                            styles.locationLogDeleteButtonText
                                                        }
                                                    >
                                                        {deletingLogId === item.id
                                                            ? "..."
                                                            : "削除"}
                                                    </Text>
                                                </Pressable>
                                            )}
                                        </Pressable>
                                    );
                                }}
                            />
                        </View>
                    </View>
                </View>
            </Modal>
        </View>
    );
}

function getAdjustedMapCenter(location: {
    latitude: number;
    longitude: number;
}) {
    return {
        latitude: location.latitude - CAMERA_CENTER_LATITUDE_OFFSET,
        longitude: location.longitude,
    };
}

function getCurrentLocationRegion(location: {
    latitude: number;
    longitude: number;
}) {
    const center = getAdjustedMapCenter(location);

    return {
        latitude: center.latitude,
        longitude: center.longitude,
        latitudeDelta: CURRENT_LOCATION_LATITUDE_DELTA,
        longitudeDelta: CURRENT_LOCATION_LONGITUDE_DELTA,
    };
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

function formatDate(value: string) {
    const date = new Date(value);

    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");

    return `${yyyy}-${mm}-${dd}`;
}

function formatTime(value: string) {
    const date = new Date(value);

    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");

    return `${hh}:${mi}`;
}

function formatTimeWithSeconds(value: string) {
    const date = new Date(value);

    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");

    return `${hh}:${mi}:${ss}`;
}

function formatPointElapsedTime(previousValue: string | undefined, value: string) {
    if (!previousValue) return "—";
    const elapsedMs = Date.parse(value) - Date.parse(previousValue);
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return "—";
    const seconds = Math.round(elapsedMs / 1000);
    const ss = String(seconds % 60).padStart(2, "0");
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${String(minutes).padStart(2, "0")}:${ss}`;
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${ss}`;
}

function formatPeriod(startValue: string, endValue: string) {
    const startDate = formatDate(startValue);
    const endDate = formatDate(endValue);
    const durationText = formatDuration(startValue, endValue);

    if (startDate === endDate) {
        return `${startDate} ${formatTime(startValue)} - ${formatTime(
            endValue,
        )}（${durationText}）`;
    }

    return `${formatDateTime(startValue)} - ${formatDateTime(
        endValue,
    )}（${durationText}）`;
}

function formatDuration(startValue: string, endValue: string) {
    const startTime = new Date(startValue).getTime();
    const endTime = new Date(endValue).getTime();

    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
        return "--:--";
    }

    const diffMs = Math.max(0, endTime - startTime);
    const totalMinutes = Math.floor(diffMs / 1000 / 60);

    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    const mm = String(minutes).padStart(2, "0");

    return `${hours}h:${mm}m`;
}

function formatDurationHms(totalSeconds: number) {
    if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
        return "--:--:--";
    }

    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = Math.floor(totalSeconds % 60);

    const hh = String(hours).padStart(2, "0");
    const mm = String(minutes).padStart(2, "0");
    const ss = String(seconds).padStart(2, "0");

    return `${hh}:${mm}:${ss}`;
}

/*
 * 推定消費カロリー
 */
function estimateCalories(
    distanceMeters: number,
    durationSeconds: number,
    weightKg: number,
) {
    if (durationSeconds <= 0 || distanceMeters <= 0 || weightKg <= 0) {
        return null;
    }

    const durationMinutes = durationSeconds / 60;
    const speedKmh = (distanceMeters / durationSeconds) * 3.6;

    let met = 3.0;

    if (speedKmh < 3) {
        met = 2.5;
    } else if (speedKmh < 4) {
        met = 3.0;
    } else if (speedKmh < 5) {
        met = 3.5;
    } else if (speedKmh < 6.5) {
        met = 4.3;
    } else if (speedKmh < 8) {
        met = 6.0;
    } else if (speedKmh < 10) {
        met = 8.3;
    } else {
        met = 10.0;
    }

    const calories = (met * 3.5 * weightKg * durationMinutes) / 200;

    return Math.round(calories);
}

function formatActivityHeaderDateTime(value: string) {
    const date = new Date(value);

    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");

    return `${yyyy}/${mm}/${dd} ${hh}:${mi}`;
}

function formatCurrentDateTime(date: Date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    const hh = String(date.getHours()).padStart(2, "0");
    const mi = String(date.getMinutes()).padStart(2, "0");
    const ss = String(date.getSeconds()).padStart(2, "0");

    return `${yyyy}/${mm}/${dd} ${hh}:${mi}:${ss}`;
}

async function getBestAddressText(latitude: number, longitude: number) {
    const googleAddress = await fetchGoogleFormattedAddress(
        latitude,
        longitude,
    );

    if (googleAddress) {
        return googleAddress;
    }

    const results = await Location.reverseGeocodeAsync({
        latitude,
        longitude,
    });

    console.log("Reverse geocode results:", results);

    const address = results[0];

    if (!address) {
        return "住所を取得できませんでした";
    }

    return formatAddress(address);
}

async function fetchGoogleFormattedAddress(
    latitude: number,
    longitude: number,
) {
    if (
        !GOOGLE_GEOCODING_API_KEY ||
        GOOGLE_GEOCODING_API_KEY === "YOUR_GOOGLE_MAPS_API_KEY"
    ) {
        return null;
    }

    try {
        const url =
            "https://maps.googleapis.com/maps/api/geocode/json" +
            `?latlng=${latitude},${longitude}` +
            "&language=ja" +
            "&region=jp" +
            `&key=${GOOGLE_GEOCODING_API_KEY}`;

        const response = await fetch(url);
        const json = await response.json();

        if (json.status !== "OK") {
            console.log("Google geocoding status:", json.status);
            return null;
        }

        const formattedAddress = json.results?.[0]?.formatted_address;

        if (
            typeof formattedAddress !== "string" ||
            formattedAddress.length === 0
        ) {
            return null;
        }

        return cleanupJapaneseFormattedAddress(formattedAddress);
    } catch (error) {
        console.error("Google reverse geocode error:", error);
        return null;
    }
}

function cleanupJapaneseFormattedAddress(value: string) {
    return value
        .replace(/^日本、?/, "")
        .replace(/^〒\d{3}-\d{4}\s*/, "")
        .trim();
}

function formatAddress(address: Location.LocationGeocodedAddress) {
    const region = address.region ?? "";
    const city = address.city ?? "";
    const district = address.district ?? "";
    const street = address.street ?? "";
    const streetNumber = address.streetNumber ?? "";
    const name = address.name ?? "";

    const areaText = [region, city, district || street]
        .filter(Boolean)
        .join("");

    const numberText = buildJapaneseBlockNumber(street, streetNumber, name);

    const addressText = [areaText, numberText].filter(Boolean).join("");

    return addressText || "住所を取得できませんでした";
}

function buildJapaneseBlockNumber(
    street: string,
    streetNumber: string,
    name: string,
) {
    const candidates = [street, streetNumber, name].filter(Boolean);

    const numericParts = candidates
        .flatMap((value) => value.match(/\d+/g) ?? [])
        .filter(Boolean);

    if (numericParts.length >= 3) {
        return `${numericParts[0]}丁目${numericParts[1]}-${numericParts[2]}`;
    }

    if (numericParts.length === 2) {
        return `${numericParts[0]}-${numericParts[1]}`;
    }

    if (numericParts.length === 1) {
        return numericParts[0];
    }

    return "";
}

function calculateRouteDistanceMeters(logs: LocationLogItem[]) {
    if (logs.length < 2) {
        return 0;
    }

    return logs.reduce((total, currentLog, index) => {
        if (index === 0) {
            return total;
        }

        const previousLog = logs[index - 1];

        if (
            !Number.isFinite(previousLog.latitude) ||
            !Number.isFinite(previousLog.longitude) ||
            !Number.isFinite(currentLog.latitude) ||
            !Number.isFinite(currentLog.longitude)
        ) {
            return total;
        }

        const distance = calculateDistanceMeters(
            previousLog.latitude,
            previousLog.longitude,
            currentLog.latitude,
            currentLog.longitude,
        );

        return total + distance;
    }, 0);
}

function calculateDistanceMeters(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
) {
    const earthRadiusMeters = 6371000;

    const dLat = toRadians(lat2 - lat1);
    const dLon = toRadians(lon2 - lon1);

    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRadians(lat1)) *
            Math.cos(toRadians(lat2)) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return earthRadiusMeters * c;
}

const SAME_SECOND_DISTANCE_THRESHOLD_METERS = 8;
const MAX_ROUTE_SPEED_METERS_PER_SECOND = 80;
const ADDRESS_REFRESH_INTERVAL_MS = 30000;
const ADDRESS_REFRESH_DISTANCE_METERS = 50;

const GOOGLE_GEOCODING_API_KEY =
    Constants.expoConfig?.extra?.googleGeocodingApiKey ?? "";

function latestLocationLogTime(
    logs: readonly { recordedAt?: string; createdAt?: string }[],
    field: "recordedAt" | "createdAt" = "recordedAt",
    latest: number | null = null,
) {
    for (const log of logs) {
        const value = log?.[field];
        const time = typeof value === "string" ? Date.parse(value) : NaN;
        if (Number.isFinite(time) && (latest === null || time > latest)) latest = time;
    }
    return latest;
}

function buildRouteLogs(logs: LocationLogItem[], onOmitted?: (log: LocationLogItem, reason: string) => void) {
    const sortedLogs = [...logs]
        .filter(
            (log) =>
                Number.isFinite(log.latitude) &&
                Number.isFinite(log.longitude) &&
                Number.isFinite(new Date(log.recordedAt).getTime()),
        )
        .sort((a, b) => {
            return (
                new Date(a.recordedAt).getTime() -
                new Date(b.recordedAt).getTime()
            );
        });

    const result: LocationLogItem[] = [];

    for (const log of sortedLogs) {
        const previous = result[result.length - 1];

        if (!previous) {
            result.push(log);
            continue;
        }

        const previousTime = new Date(previous.recordedAt).getTime();
        const currentTime = new Date(log.recordedAt).getTime();

        const elapsedMs = currentTime - previousTime;

        if (elapsedMs <= 0) {
            onOmitted?.(log, "legacy-non-increasing-time");
            continue;
        }

        const distance = calculateDistanceMeters(
            previous.latitude,
            previous.longitude,
            log.latitude,
            log.longitude,
        );

        // ほぼ同じ地点は除外
        if (distance < 1) {
            onOmitted?.(log, "legacy-within-one-meter");
            continue;
        }

        // 同じ秒の近接ログは除外
        const previousSecond = Math.floor(previousTime / 1000);
        const currentSecond = Math.floor(currentTime / 1000);

        if (
            previousSecond === currentSecond &&
            distance < SAME_SECOND_DISTANCE_THRESHOLD_METERS
        ) {
            onOmitted?.(log, "legacy-nearby-in-same-second");
            continue;
        }

        // GPS飛び値を除外
        const elapsedSeconds = elapsedMs / 1000;
        const speedMetersPerSecond = distance / elapsedSeconds;

        if (speedMetersPerSecond > MAX_ROUTE_SPEED_METERS_PER_SECOND) {
            onOmitted?.(log, "legacy-speed-over-80-mps");
            continue;
        }

        result.push(log);
    }

    return result;
}

function toRadians(value: number) {
    return (value * Math.PI) / 180;
}

function formatDistance(value: number) {
    if (!Number.isFinite(value)) {
        return "-";
    }

    if (value >= 1000) {
        return `${(value / 1000).toFixed(2)}km`;
    }

    return `${Math.round(value)}m`;
}

function buildMarkerDescription(log: LocationLogItem) {
    const dateText = formatDateTime(log.recordedAt);

    if (!log.memo) {
        return dateText;
    }

    return `${dateText} / ${log.memo}`;
}

function normalizeLocationLogs(data: any[]): LocationLogItem[] {
    return (data ?? [])
        .map((item) => ({
            id: item.id,
            userId: item.userId ?? "",
            latitude: Number(item.latitude),
            longitude: Number(item.longitude),
            accuracy: item.accuracy,
            recordedAt: item.recordedAt,
            memo: item.memo,
            recordingSessionId: item.recordingSessionId ?? null,
            recordingSessionName: item.recordingSessionName ?? null,
            source: item.source ?? null,
        }))
        .filter(
            (item) =>
                Number.isFinite(item.latitude) &&
                Number.isFinite(item.longitude) &&
                Number.isFinite(new Date(item.recordedAt).getTime()),
        )
        .sort((a, b) => {
            return (
                new Date(b.recordedAt).getTime() -
                new Date(a.recordedAt).getTime()
            );
        });
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: "#fff",
    },
    map: {
        ...StyleSheet.absoluteFillObject,
    },
    center: {
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
    },

    activityHistoryHeader: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        minHeight: 58,
        paddingHorizontal: 10,
        paddingBottom: 8,
        flexDirection: "row",
        alignItems: "flex-end",
        backgroundColor: "#06395f",
        zIndex: 2000,
        elevation: 20,
    },

    activityHistoryHeaderButton: {
        width: 46,
        height: 44,
        alignItems: "center",
        justifyContent: "center",
    },

    activityHistoryBackText: {
        color: "#ffffff",
        fontSize: 42,
        lineHeight: 42,
        fontWeight: "300",
    },

    activityHistoryHeaderTitle: {
        flex: 1,
        paddingBottom: 9,
        textAlign: "center",
        color: "#ffffff",
        fontSize: 17,
        fontWeight: "600",
    },

    activityHistoryMenuBackdrop: {
        ...StyleSheet.absoluteFillObject,
        zIndex: 2050,
    },

    activityHistoryMenu: {
        position: "absolute",
        right: 12,
        width: 320,

        backgroundColor: "#ffffff",
        borderRadius: 12,

        overflow: "hidden",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 4,
        },
        shadowOpacity: 0.18,
        shadowRadius: 8,

        elevation: 12,

        zIndex: 2100,
    },

    activityHistoryMenuItem: {
        minHeight: 52,
        paddingHorizontal: 16,
        paddingVertical: 13,
        justifyContent: "center",
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: "#e5e7eb",
    },

    activityHistoryMenuItemPressed: {
        backgroundColor: "#f1f5f8",
    },

    activityHistoryMenuItemRow: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
    },

    activityHistoryMenuItemText: {
        flexShrink: 1,
        color: "#123b5d",
        fontSize: 14,
        fontWeight: "600",
    },

    activityHistoryMapLayerSection: {
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 14,

        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: "#e5e7eb",
    },

    activityHistoryMapLayerTitle: {
        marginBottom: 10,

        color: "#123b5d",
        fontSize: 13,
        fontWeight: "700",
    },

    activityHistoryMapLayerRow: {
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 8,
    },

    activityHistoryMapLayerButton: {
        paddingHorizontal: 12,
        paddingVertical: 7,

        borderRadius: 16,
        borderWidth: 1,
        borderColor: "#cbd5dc",

        backgroundColor: "#ffffff",
    },

    activityHistoryMapLayerButtonActive: {
        backgroundColor: "#06395f",
        borderColor: "#06395f",
    },

    activityHistoryMapLayerButtonPressed: {
        opacity: 0.75,
    },

    activityHistoryMapLayerButtonText: {
        color: "#31546d",
        fontSize: 12,
        fontWeight: "600",
    },

    activityHistoryMapLayerButtonTextActive: {
        color: "#ffffff",
    },

    activityHistoryMenuItemCount: {
        color: "#7b8790",
        fontSize: 12,
    },

    activityHistoryMenuIcon: {
        color: "#ffffff",
        fontSize: 18,
        fontWeight: "bold",
        letterSpacing: 1,
    },

    activityHistorySummaryCard: {
        position: "absolute",
        left: 0,
        right: 0,
        bottom: 0,

        backgroundColor: "rgba(255,255,255,0.98)",

        paddingTop: 14,
        paddingHorizontal: 18,

        borderTopLeftRadius: 0,
        borderTopRightRadius: 0,

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: -3,
        },
        shadowOpacity: 0.12,
        shadowRadius: 8,

        elevation: 12,

        zIndex: 1500,
    },

    activityDistanceRow: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",

        minHeight: 64,
    },

    activityDistanceIcon: {
        marginRight: 14,

        color: "#06395f",

        fontSize: 30,
        fontWeight: "700",
    },

    activityDistanceValue: {
        color: "#06395f",

        fontSize: 40,
        lineHeight: 46,

        fontWeight: "700",

        letterSpacing: -1,
    },

    activityDistanceUnit: {
        fontSize: 21,
        fontWeight: "600",
    },

    activityDistanceComparison: {
        alignSelf: "stretch",
        fontSize: 14,
        fontWeight: "600",
        textAlign: "center",
    },

    activityStatsDivider: {
        height: StyleSheet.hairlineWidth,

        backgroundColor: "#dfe5e9",

        marginTop: 2,
    },

    activityStatsRow: {
        flexDirection: "row",

        alignItems: "stretch",

        paddingTop: 12,
    },

    activityStatItem: {
        flex: 1,

        alignItems: "center",
        justifyContent: "center",

        paddingHorizontal: 4,
    },

    activityStatVerticalDivider: {
        width: StyleSheet.hairlineWidth,

        backgroundColor: "#dfe5e9",

        marginVertical: 4,
    },

    activityStatIcon: {
        color: "#06395f",

        fontSize: 21,

        marginBottom: 4,
    },

    activityStatValue: {
        color: "#06395f",

        fontSize: 21,

        fontWeight: "700",
    },

    activityStatLabel: {
        marginTop: 4,

        color: "#6b7780",

        fontSize: 10,

        textAlign: "center",
    },

    infoBox: {
        position: "absolute",
        left: 16,
        right: 16,
        bottom: 48,
        padding: 14,
        backgroundColor: "rgba(255,255,255,0.94)",
        borderRadius: 12,
        borderWidth: 1,
        borderColor: "#ddd",
    },
    infoTitle: {
        fontSize: 16,
        fontWeight: "bold",
        marginBottom: 6,
    },
    infoText: {
        fontSize: 13,
        marginBottom: 2,
        color: "#333",
    },
    latestInfoRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        flexWrap: "wrap",
        marginBottom: 2,
    },
    latestInfoText: {
        marginBottom: 0,
    },
    routeToggleButton: {
        marginTop: 10,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        alignItems: "center",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    routeToggleButtonText: {
        color: "#2f4f66",
        fontWeight: "bold",
        fontSize: 13,
    },
    logPointMarker: {
        width: 12,
        height: 12,
        borderRadius: 6,
        borderWidth: 2,
        borderColor: "#ffffff",
    },

    foregroundLogPointMarker: {
        backgroundColor: "rgba(75, 111, 143, 0.95)",
    },

    backgroundLogPointMarker: {
        backgroundColor: "rgba(209, 213, 219, 0.95)",
    },

    selectedPointMarker: {
        width: 18,
        height: 18,
        borderRadius: 9,
        borderWidth: 3,
        borderColor: "#ffffff",
    },
    pointMarkerContainer: {
        width: 28,
        height: 28,
        alignItems: "center",
        justifyContent: "center",
    },
    endpointMarkerContainer: {
        width: 60,
        height: 72,
        alignItems: "center",
        justifyContent: "flex-start",
        overflow: "visible",
    },
    mapPinContainer: {
        width: 60,
        height: 68,
        alignItems: "center",
        justifyContent: "flex-start",
        overflow: "visible",
    },

    startMapPinBody: {
        width: 36,
        height: 36,
        borderRadius: 18,

        backgroundColor: "#22C7B8",

        borderWidth: 2,
        borderColor: "#169F94",

        alignItems: "center",
        justifyContent: "center",

        zIndex: 2,

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 2,
        },
        shadowOpacity: 0.2,
        shadowRadius: 2,

        elevation: 5,
    },

    startMapPinCenter: {
        width: 15,
        height: 15,
        borderRadius: 7.5,

        backgroundColor: "#087F76",
    },

    startMapPinTail: {
        width: 0,
        height: 0,

        marginTop: -6,

        borderLeftWidth: 10,
        borderRightWidth: 10,
        borderTopWidth: 18,

        borderLeftColor: "transparent",
        borderRightColor: "transparent",
        borderTopColor: "#22C7B8",

        zIndex: 1,
    },

    endMapPinBody: {
        width: 40,
        height: 40,
        borderRadius: 20,

        backgroundColor: "#F44336",

        borderWidth: 2,
        borderColor: "#D32F2F",

        alignItems: "center",
        justifyContent: "center",

        zIndex: 2,
        elevation: 3,
    },

    endMapPinCenter: {
        width: 17,
        height: 17,
        borderRadius: 8.5,
        backgroundColor: "#B71C1C",
    },

    endMapPinTail: {
        width: 0,
        height: 0,

        marginTop: -5,

        borderLeftWidth: 11,
        borderRightWidth: 11,
        borderTopWidth: 20,

        borderLeftColor: "transparent",
        borderRightColor: "transparent",
        borderTopColor: "#F44336",

        zIndex: 1,
    },
    memoRow: {
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 6,
        marginTop: 2,
    },
    memoTextInRow: {
        flexShrink: 1,
    },
    recordingSettingBadge: {
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 999,
        backgroundColor: "#eef3f7",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    recordingSettingBadgeText: {
        color: "#2f4f66",
        fontSize: 12,
        fontWeight: "bold",
    },

    mapLayerRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginTop: 10,
    },

    mapLayerButton: {
        flex: 1,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        alignItems: "center",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },

    mapLayerButtonActive: {
        backgroundColor: "#4b6f8f",
        borderColor: "#4b6f8f",
    },

    mapLayerButtonPressed: {
        opacity: 0.75,
    },

    mapLayerButtonText: {
        color: "#2f4f66",
        fontWeight: "bold",
        fontSize: 12,
    },

    mapLayerButtonTextActive: {
        color: "#ffffff",
    },

    mapActionButtonRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        marginTop: 8,
    },

    mapActionButton: {
        flex: 1,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: "#eef3f7",
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },

    mapActionButtonActive: {
        backgroundColor: "#4b6f8f",
        borderColor: "#4b6f8f",
    },

    mapActionButtonPressed: {
        opacity: 0.75,
    },

    mapActionButtonText: {
        color: "#2f4f66",
        fontWeight: "bold",
        fontSize: 13,
    },

    mapActionButtonTextActive: {
        color: "#ffffff",
    },

    routeFitButton: {
        marginTop: 8,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: "#e6edf3",
        alignItems: "center",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },
    routeFitButtonText: {
        color: "#2f4f66",
        fontWeight: "bold",
        fontSize: 13,
    },
    pointCountRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        marginTop: 2,
        marginBottom: 2,
    },
    currentUserOverlayMarker: {
        position: "absolute",
        width: 70,
        height: 70,
        borderRadius: 35,
        backgroundColor: "#ffffff",
        borderWidth: 4,
        borderColor: "#4b6f8f",
        overflow: "hidden",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        elevation: 1000,
    },

    currentUserOverlayMarkerImage: {
        width: "100%",
        height: "100%",
    },

    currentUserOverlayMarkerFallback: {
        width: "100%",
        height: "100%",
        backgroundColor: "#4b6f8f",
        alignItems: "center",
        justifyContent: "center",
    },

    currentUserOverlayMarkerFallbackText: {
        color: "#ffffff",
        fontSize: 18,
        fontWeight: "bold",
    },
    routeFitButtonActive: {
        backgroundColor: "#4b6f8f",
        borderColor: "#4b6f8f",
    },

    routeFitButtonPressed: {
        opacity: 0.75,
    },

    routeFitButtonTextActive: {
        color: "#ffffff",
    },
    currentAddressBubble: {
        position: "absolute",
        width: 240,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: "rgba(255, 255, 255, 0.96)",
        borderWidth: 1,
        borderColor: "#c8d6e0",
        zIndex: 1200,
        elevation: 1200,
    },

    currentAddressBubbleTitle: {
        fontSize: 12,
        fontWeight: "bold",
        color: "#2f4f66",
        marginBottom: 3,
    },

    currentAddressBubbleText: {
        fontSize: 12,
        color: "#333333",
        lineHeight: 17,
    },

    currentAddressBubbleArrow: {
        position: "absolute",
        left: 112,
        bottom: -8,
        width: 16,
        height: 16,
        backgroundColor: "rgba(255, 255, 255, 0.96)",
        borderRightWidth: 1,
        borderBottomWidth: 1,
        borderColor: "#c8d6e0",
        transform: [{ rotate: "45deg" }],
    },
    liveRecordingInfoColumn: {
        flexDirection: "column",
        alignItems: "flex-start",
        gap: 4,
    },
    recordingSettingRow: {
        flexDirection: "row",
        justifyContent: "flex-end",
        alignItems: "center",
    },
    recordPointCountText: {
        flex: 1,
        flexShrink: 1,
        marginRight: 8,
    },
    pointCountColumn: {
        marginTop: 4,
    },

    pointCountText: {
        marginBottom: 4,
    },

    mapActionButtonDisabled: {
        opacity: 0.5,
    },

    mapActionButtonTextDisabled: {
        color: "#777",
    },

    selectedLocationMarkerContainer: {
        width: 44,
        height: 44,
        alignItems: "center",
        justifyContent: "center",
    },

    selectedLocationMarker: {
        width: 34,
        height: 34,
        borderRadius: 17,
        backgroundColor: "rgba(255, 59, 48, 0.28)",
        borderWidth: 4,
        borderColor: "#ff3b30",
        alignItems: "center",
        justifyContent: "center",
    },

    selectedLocationMarkerCenter: {
        width: 12,
        height: 12,
        borderRadius: 6,
        backgroundColor: "#ff3b30",
        borderWidth: 2,
        borderColor: "#ffffff",
    },

    locationLogListButton: {
        marginTop: 10,
        paddingVertical: 10,
        borderRadius: 8,
        backgroundColor: "#4b6f8f",
        alignItems: "center",
    },

    locationLogListButtonText: {
        color: "#ffffff",
        fontSize: 13,
        fontWeight: "bold",
    },

    locationLogListModalContainer: {
        flex: 1,
    },

    locationLogListPanel: {
        position: "absolute",
        left: 8,
        right: 8,
        height: "40%",
        backgroundColor: "rgba(255,255,255,0.98)",
        borderRadius: 12,
        borderWidth: 1,
        borderColor: "#c8d6e0",
        overflow: "hidden",
        // Modal自体が地図とは別の最前面レイヤーに描画されるため、
        // スタート・ゴールアイコン側とのzIndex/elevation競合を避ける。
    },

    locationLogListHeader: {
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: "#d9e0e5",
    },

    locationLogListTitle: {
        fontSize: 16,
        fontWeight: "bold",
        color: "#333333",
    },

    locationLogListHeading: {
        flex: 1,
        marginRight: 8,
    },

    locationLogListSubTitle: {
        marginTop: 2,
        fontSize: 12,
        color: "#666666",
    },

    locationLogListCloseButton: {
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 7,
        backgroundColor: "#eef3f7",
        borderWidth: 1,
        borderColor: "#c8d6e0",
    },

    locationLogListCloseButtonText: {
        color: "#2f4f66",
        fontSize: 12,
        fontWeight: "bold",
    },

    locationLogListColumnHeader: {
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 8,
        paddingVertical: 6,
        backgroundColor: "#f6f8fa",
        borderBottomWidth: 1,
        borderBottomColor: "#dddddd",
    },

    locationLogTable: {
        flex: 1,
    },

    locationLogNoHeader: {
        width: 26,
        flexShrink: 0,
        textAlign: "left",
        fontSize: 11,
        color: "#666666",
    },

    locationLogTimeHeader: {
        flex: 1.3,
        minWidth: 0,
        textAlign: "center",
        fontSize: 11,
        color: "#666666",
    },

    locationLogDistanceHeader: {
        flex: 0.9,
        minWidth: 0,
        textAlign: "right",
        paddingRight: 2,
        fontSize: 11,
        color: "#666666",
    },

    locationLogElapsedHeader: {
        flex: 1.15,
        minWidth: 0,
        textAlign: "center",
        fontSize: 11,
        color: "#666666",
    },

    locationLogSourceHeader: {
        flex: 1.35,
        minWidth: 0,
        textAlign: "center",
        fontSize: 11,
        color: "#666666",
    },

    locationLogAccuracyHeader: {
        flex: 0.9,
        minWidth: 0,
        textAlign: "right",
        paddingRight: 2,
        fontSize: 11,
        color: "#666666",
    },

    locationLogDeleteHeaderSpace: {
        width: 42,
        flexShrink: 0,
    },

    locationLogListItem: {
        flexDirection: "row",
        alignItems: "center",
        minHeight: 48,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: "#dddddd",
        borderLeftWidth: 4,
        borderLeftColor: "transparent",
        paddingLeft: 4,
    },

    locationLogListItemSelected: {
        backgroundColor: "#fff0ee",
        borderLeftWidth: 4,
        borderLeftColor: "#ff3b30",
    },

    locationLogNo: {
        width: 26,
        flexShrink: 0,
        textAlign: "left",
        fontSize: 12,
        color: "#555555",
    },

    locationLogTime: {
        flex: 1.3,
        minWidth: 0,
        textAlign: "center",
        fontSize: 12,
        fontWeight: "600",
        color: "#222222",
    },

    locationLogDistance: {
        flex: 0.9,
        minWidth: 0,
        textAlign: "right",
        paddingRight: 2,
        fontSize: 11,
        color: "#444444",
    },

    locationLogElapsed: {
        flex: 1.15,
        minWidth: 0,
        textAlign: "center",
        fontSize: 11,
        fontVariant: ["tabular-nums"],
        color: "#444444",
    },

    locationLogSourceColumn: {
        flex: 1.35,
        minWidth: 0,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 3,
    },

    locationLogSourceBadge: {
        width: 20,
        height: 20,
        lineHeight: 20,
        borderRadius: 10,
        textAlign: "center",
        overflow: "hidden",
        fontSize: 11,
        fontWeight: "bold",
    },

    locationLogSourceForeground: {
        backgroundColor: "#4b6f8f",
        color: "#ffffff",
    },

    locationLogSourceBackground: {
        backgroundColor: "#d1d5db",
        color: "#333333",
    },

    locationLogSourceText: {
        flexShrink: 1,
        maxWidth: 55,
        fontSize: 9,
        color: "#666666",
    },

    locationLogAccuracy: {
        flex: 0.9,
        minWidth: 0,
        textAlign: "right",
        paddingRight: 2,
        fontSize: 12,
        color: "#444444",
    },

    locationLogAccuracyWarning: {
        color: "#d32f2f",
        fontWeight: "bold",
    },

    locationLogDeleteButton: {
        width: 42,
        flexShrink: 0,
        paddingVertical: 7,
        borderRadius: 6,
        backgroundColor: "#b94a48",
        alignItems: "center",
    },

    locationLogDeleteButtonDisabled: {
        opacity: 0.5,
    },

    locationLogDeleteButtonText: {
        color: "#ffffff",
        fontSize: 11,
        fontWeight: "bold",
    },

    locationLogFlatList: {
        flex: 1,
    },

    pixelMapUnderConstruction: {
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 32,
        backgroundColor: "#f5f5f5",
        transform: [{ translateY: -60 }],
    },

    pixelMapUnderConstructionIcon: {
        fontSize: 56,
        marginBottom: 16,
    },

    pixelMapUnderConstructionTitle: {
        fontSize: 20,
        fontWeight: "bold",
        color: "#333",
        textAlign: "center",
    },

    pixelMapUnderConstructionText: {
        marginTop: 10,
        fontSize: 14,
        lineHeight: 22,
        color: "#666",
        textAlign: "center",
    },

    sharedCurrentLocationSummary: {
        paddingVertical: 4,
    },

    sharedCurrentLocationTitleRow: {
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
    },

    sharedCurrentLocationTitleColumn: {
        flex: 1,
    },

    sharedCurrentLocationTitle: {
        color: "#06395f",
        fontSize: 18,
        fontWeight: "700",
    },

    sharedCurrentLocationAddress: {
        marginTop: 4,

        color: "#667681",
        fontSize: 13,
        lineHeight: 19,
    },

    sharedCurrentLocationStatusRow: {
        marginTop: 14,

        minHeight: 42,

        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 7,

        borderRadius: 10,

        backgroundColor: "#e7f8f6",
    },

    sharedCurrentLocationStatusText: {
        color: "#087f75",
        fontSize: 14,
        fontWeight: "700",
    },

    routeEndpointOverlayMarker: {
        position: "absolute",
        width: ROUTE_ENDPOINT_MARKER_SIZE,
        height: ROUTE_ENDPOINT_MARKER_SIZE,
        zIndex: 900,
        elevation: 900,
        alignItems: "center",
        justifyContent: "center",
    },

    routeEndpointOverlayMarkerImage: {
        width: "100%",
        height: "100%",
    },
});
