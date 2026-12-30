import "react-native-get-random-values";
import { cleanupLegacyBackgroundTaskStageDiagnosticsOnce } from "./src/tasks/backgroundLocationTask";

import { Authenticator } from "@aws-amplify/ui-react-native";
import { Amplify } from "aws-amplify";
import { Hub, I18n } from "aws-amplify/utils";
import { getCurrentUser, signIn, signOut } from "aws-amplify/auth";
import { StatusBar } from "expo-status-bar";
import {
    ActivityIndicator,
    Alert,
    AppState,
    Linking,
    Platform,
    Pressable,
    StyleSheet,
    Text,
    type AppStateStatus,
    View,
} from "react-native";
import {
    type ReactNode,
    type ComponentProps,
    useCallback,
    useEffect,
    useRef,
    useState,
} from "react";
import {
    SafeAreaProvider,
    useSafeAreaInsets,
} from "react-native-safe-area-context";
import {
    TourProvider,
    type TourDefinition,
    type TooltipRenderProps,
} from "guideway";

import outputs from "./amplify_outputs.json";
import RootNavigator, {
    rootNavigationRef,
} from "./src/navigation/RootNavigator";
import {
    configureRevenueCat,
    identifyRevenueCatUser,
    logoutRevenueCatUser,
} from "./src/services/revenueCatService";
import {
    checkCurrentDeviceSession,
    clearLocalDeviceSessionRegistration,
    initializeCurrentDeviceSession,
} from "./src/services/singleDeviceSessionService";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { SAMPLE_ACTIVITY_SESSION_ID } from "./src/data/sampleActivity";
import { checkForOtaUpdate } from "./src/services/otaUpdateService";

import {
    createDiagnosedSignIn,
    LOGIN_RECOVERY_HINT,
    needsLoginRecoveryHint,
} from "./src/utils/authFailureDiagnostic";

const authenticatorServices = { handleSignIn: createDiagnosedSignIn(signIn) };
function LoginRecoveryFooter() {
    return (
        <Text accessibilityRole="text" style={{ padding: 16 }}>
            {LOGIN_RECOVERY_HINT}
        </Text>
    );
}
type SignInField = {
    name: string;
    type?: string;
};
function DiagnosedSignIn(props: ComponentProps<typeof Authenticator.SignIn>) {
    /*
     * Androidの自動入力サービスに
     * ログインIDとパスワードの用途を明示する。
     * iOSでは既存の入力欄設定を維持する。
     */
    const fields =
        Platform.OS === "android"
            ? props.fields?.map((field: SignInField) => {
                  if (field.name === "password" || field.type === "password") {
                      return {
                          ...field,
                          autoComplete: "current-password" as const,
                          importantForAutofill: "yes" as const,
                      };
                  }

                  if (
                      field.name === "username" ||
                      field.name === "email" ||
                      field.type === "email"
                  ) {
                      return {
                          ...field,
                          autoComplete: "username" as const,
                          importantForAutofill: "yes" as const,
                      };
                  }

                  return field;
              })
            : props.fields;

    return (
        <Authenticator.SignIn
            {...props}
            fields={fields}
            Footer={
                needsLoginRecoveryHint(props.error)
                    ? LoginRecoveryFooter
                    : props.Footer
            }
        />
    );
}
const signUpLegalDocuments = [
    { label: "プライバシーポリシー", url: "https://hiroshi375.github.io/LocationTrackerApp/privacy/" },
    { label: "利用規約", url: "https://hiroshi375.github.io/LocationTrackerApp/terms/" },
];

function SignUpLegalHeader(props: ComponentProps<typeof Authenticator.SignUp.Header>) {
    return (
        <>
            <Authenticator.SignUp.Header {...props} />
            <View style={{ paddingHorizontal: 16, paddingBottom: 12 }}>
                <Text>登録前に、メールアドレスなどの取り扱いをご確認ください。</Text>
                {signUpLegalDocuments.map(({ label, url }) => (
                    <Pressable
                        key={url}
                        accessibilityRole="link"
                        style={{ minHeight: 48, justifyContent: "center", alignSelf: "flex-start" }}
                        onPress={() => {
                            void Linking.openURL(url).catch(() => {
                                Alert.alert("ページを開けません", "通信状態を確認して、再度お試しください。");
                            });
                        }}
                    >
                        <Text style={{ color: "#06395f", textDecorationLine: "underline" }}>
                            {label}
                        </Text>
                    </Pressable>
                ))}
            </View>
        </>
    );
}

function DisplayNameSignUp(props: ComponentProps<typeof Authenticator.SignUp>) {
    return (
        <Authenticator.SignUp
            {...props}
            Header={SignUpLegalHeader}
            fields={props.fields?.map((field: SignInField) =>
                field.name === "name"
                    ? { ...field, label: "表示名", placeholder: "表示名を入力", isRequired: true }
                    : field,
            )}
        />
    );
}
const authenticatorComponents = {
    SignIn: DiagnosedSignIn,
    SignUp: DisplayNameSignUp,
};

Amplify.configure(outputs);

/*
 * 3部構成のGuidewayを、
 * 全体で1〜12の通し番号として表示する。
 */
const GUIDEWAY_TOTAL_STEPS = 12;

const GUIDEWAY_GLOBAL_STEP_NUMBER: Record<string, number> = {
    // 1部：ホーム
    "home-auto-recording": 1,
    "home-recording-map": 2,
    "home-activity-history": 3,
    "home-sharing": 4,

    // 2部：アクティビティ履歴
    "activity-history-search": 5,
    "activity-history-list": 6,
    "activity-history-card": 7,
    "activity-history-actions": 8,

    // 3部：アクティビティ地図
    "activity-map-layer": 9,
    "activity-map-points": 10,
    "activity-map-route": 11,
    "activity-map-log-list": 12,
};

const appTours: TourDefinition[] = [
    {
        id: "home-tutorial",
        //showOnce: true,
        steps: [
            {
                id: "home-auto-recording",
                title: "自動記録",
                body: "「自動記録開始」を押すと、移動中の位置情報を自動で記録します。記録頻度や記録する移動距離も設定できます。",
                placement: "auto",
            },
            {
                id: "home-recording-map",
                title: "地図表示",
                body: "「地図で見る」から、記録中の現在地や移動ルートを地図上で確認できます。",
                placement: "auto",
            },
            {
                id: "home-activity-history",
                title: "アクティビティ履歴",
                body: "過去に記録したアクティビティを確認できます。記録したルートや移動距離なども確認できます。",
                placement: "auto",
            },
            {
                id: "home-sharing",
                title: "リアルタイム共有",
                body: "現在地を共有するユーザーを選択できます。自動記録中でなくても現在地をリアルタイムで共有できます。",
                placement: "auto",
            },
        ],

        /*
         * Home Guidewayを最後まで完了した場合だけ、
         * 続けてアクティビティ履歴Guidewayへ進む。
         *
         * 「スキップ」の場合はonCompleteは呼ばれないため、
         * アクティビティ履歴へは遷移しない。
         */
        onComplete: () => {
            /*
             * GuidewayのOverlayが閉じるまで少し待ってから
             * 次の画面へ遷移する。
             */
            setTimeout(() => {
                if (!rootNavigationRef.isReady()) {
                    console.warn(
                        "[Guideway] Navigation is not ready after home tutorial.",
                    );

                    return;
                }

                rootNavigationRef.navigate("LocationLog", {
                    startTutorial: true,
                });
            }, 250);
        },
    },
    {
        id: "activity-history-tutorial",
        //showOnce: true,
        steps: [
            {
                id: "activity-history-search",
                title: "アクティビティ検索",
                body: "アクティビティ名を入力すると、保存済みの履歴を絞り込んで検索できます。",
                placement: "auto",
            },
            {
                id: "activity-history-list",
                title: "アクティビティ履歴",
                body: "記録したアクティビティが新しい順に表示されます。期間、距離、記録ポイント数などを確認できます。",
                placement: "auto",
            },
            {
                id: "activity-history-card",
                title: "アクティビティの詳細",
                body: "アクティビティを選ぶと、記録条件や移動情報、アクティビティ区分などを確認できます。",
                placement: "auto",
            },
            {
                id: "activity-history-actions",
                title: "アクティビティの操作",
                body: "地図表示、タイトル変更、共有、削除などの操作を行えます。最後にサンプルアクティビティの地図を使って、地図画面の操作を確認します。",
                placement: "auto",
            },
        ],

        /*
         * アクティビティ履歴Guidewayを最後まで完了したら、
         * サンプルアクティビティの地図へ自動遷移し、
         * 続けて地図Guidewayを開始する。
         */
        onComplete: () => {
            setTimeout(() => {
                if (!rootNavigationRef.isReady()) {
                    console.warn(
                        "[Guideway] Navigation is not ready after activity history tutorial.",
                    );

                    return;
                }

                rootNavigationRef.navigate("LocationMap", {
                    recordingSessionId: SAMPLE_ACTIVITY_SESSION_ID,
                    startMapTutorial: true,
                });
            }, 250);
        },
    },

    {
        id: "activity-map-tutorial",
        //showOnce: true,
        steps: [
            {
                id: "activity-map-layer",
                title: "地図の種類",
                body: "標準、航空写真、レトロ風など、地図の表示方法を切り替えられます。ドット絵風マップは現在準備中です。",
                placement: "auto",
            },
            {
                id: "activity-map-points",
                title: "記録ポイントを表示",
                body: "「ポイント表示」をONにすると、位置情報を記録した地点を地図上に表示できます。もう一度押すと非表示にできます。",
                placement: "auto",
            },
            {
                id: "activity-map-route",
                title: "ルート全体表示",
                body: "過去のアクティビティでは、移動ルート全体が画面内に収まるように表示されます。",
                placement: "auto",
            },
            {
                id: "activity-map-log-list",
                title: "記録ポイント一覧",
                body: "記録した地点を一覧で確認できます。各ポイントの時刻、foreground・background、位置精度などを確認できます。",
                placement: "auto",
            },
        ],
    },
];

function GlobalGuidewayTooltip({
    step,
    isFirst,
    isLast,
    next,
    back,
    skip,
}: TooltipRenderProps) {
    const globalStepNumber = GUIDEWAY_GLOBAL_STEP_NUMBER[step.id] ?? 1;

    return (
        <View style={styles.guidewayTooltip}>
            {step.title ? (
                <Text style={styles.guidewayTooltipTitle}>{step.title}</Text>
            ) : null}

            {typeof step.body === "string" ? (
                <Text style={styles.guidewayTooltipBody}>{step.body}</Text>
            ) : (
                step.body
            )}

            <View style={styles.guidewayProgressRow}>
                <Text style={styles.guidewayProgressText}>
                    {globalStepNumber}/{GUIDEWAY_TOTAL_STEPS}
                </Text>
            </View>

            <View style={styles.guidewayButtonRow}>
                <Pressable
                    style={({ pressed }) => [
                        styles.guidewaySkipButton,
                        pressed && styles.guidewayButtonPressed,
                    ]}
                    onPress={skip}
                >
                    <Text style={styles.guidewaySkipButtonText}>スキップ</Text>
                </Pressable>

                <View style={styles.guidewayNavigationButtons}>
                    {!isFirst && (
                        <Pressable
                            style={({ pressed }) => [
                                styles.guidewayBackButton,
                                pressed && styles.guidewayButtonPressed,
                            ]}
                            onPress={back}
                        >
                            <Text style={styles.guidewayBackButtonText}>
                                戻る
                            </Text>
                        </Pressable>
                    )}

                    <Pressable
                        style={({ pressed }) => [
                            styles.guidewayNextButton,
                            pressed && styles.guidewayButtonPressed,
                        ]}
                        onPress={next}
                    >
                        <Text style={styles.guidewayNextButtonText}>
                            {isLast ? "完了" : "次へ"}
                        </Text>
                    </Pressable>
                </View>
            </View>
        </View>
    );
}

/*
 * Amplify Authenticatorを日本語表示にする。
 */
I18n.putVocabulariesForLanguage("ja", {
    // ログイン画面
    "Sign In": "ログイン",
    "Sign in": "ログイン",
    "Sign in to your account": "ログイン",
    "Signing in": "ログイン中...",
    "Sign In with Amazon": "Amazonでログイン",
    "Sign In with Apple": "Appleでログイン",
    "Sign In with Facebook": "Facebookでログイン",
    "Sign In with Google": "Googleでログイン",

    Username: "ユーザー名",
    "Enter your Username": "ユーザー名を入力",
    "Enter your username": "ユーザー名を入力",

    Password: "パスワード",
    "Enter your Password": "パスワードを入力",
    "Enter your password": "パスワードを入力",

    "Forgot your password?": "パスワードをお忘れですか？",
    "Forgot Password?": "パスワードをお忘れですか？",

    "No account?": "アカウントをお持ちでないですか？",
    "Create Account": "アカウント作成",
    "Create account": "アカウント作成",

    // アカウント作成画面
    "Create a new account": "新しいアカウントを作成",
    "Creating Account": "アカウントを作成中...",
    "Creating account": "アカウントを作成中...",

    Email: "メールアドレス",
    "Enter your Email": "メールアドレスを入力",
    "Enter your email": "メールアドレスを入力",

    "Phone Number": "電話番号",

    "Confirm Password": "パスワード確認",
    "Please confirm your Password": "パスワードを再入力",
    "Confirm your password": "パスワードを再入力",

    "Already have an account?": "すでにアカウントをお持ちですか？",

    // 確認コード
    "Confirmation Code": "確認コード",
    "Confirmation code": "確認コード",
    "Enter your Confirmation Code": "確認コードを入力",
    "Enter your confirmation code": "確認コードを入力",

    Confirm: "確認",
    Confirming: "確認中...",

    "Resend Code": "確認コードを再送信",
    "Resend code": "確認コードを再送信",
    "Resending Code": "確認コードを再送信中...",

    "We Emailed You": "確認コードをメールで送信しました",
    "Your code is on the way. To log in, enter the code we emailed to":
        "ログインするには、メールで送信された確認コードを入力してください。",

    // パスワードリセット
    "Reset Password": "パスワードをリセット",
    "Reset password": "パスワードをリセット",
    "Reset your password": "パスワードをリセット",

    "Send Code": "確認コードを送信",
    "Send code": "確認コードを送信",
    Sending: "送信中...",

    "New Password": "新しいパスワード",
    "Enter your new password": "新しいパスワードを入力",

    "Back to Sign In": "ログイン画面に戻る",
    "Back to Sign in": "ログイン画面に戻る",

    Submit: "送信",

    // パスワード変更
    "Change Password": "パスワードを変更",
    "Change password": "パスワードを変更",

    // 一般
    Skip: "スキップ",
    Cancel: "キャンセル",
    Continue: "続ける",

    // 主なエラーメッセージ
    "Incorrect username or password.":
        "メールアドレスまたはパスワードが正しくありません。",

    "User does not exist.": "ユーザーが見つかりません。",

    "User already exists": "このユーザーはすでに登録されています。",

    "An account with the given email already exists.":
        "このメールアドレスはすでに登録されています。",

    "Invalid verification code provided, please try again.":
        "確認コードが正しくありません。もう一度入力してください。",

    "Invalid code provided, please request a code again.":
        "確認コードが正しくありません。確認コードを再送信してください。",

    "Attempt limit exceeded, please try after some time.":
        "試行回数の上限を超えました。しばらくしてからもう一度お試しください。",

    "Password attempts exceeded":
        "パスワードの試行回数を超えました。しばらくしてからもう一度お試しください。",

    "Network error": "ネットワークエラーが発生しました。",

    "Password did not conform with policy":
        "パスワードが必要な条件を満たしていません。",

    "Password must have at least 8 characters":
        "パスワードは8文字以上で入力してください。",

    "Passwords must match": "パスワードが一致していません。",
});

/*
 * 表示言語を日本語に固定する。
 */
I18n.setLanguage("ja");

function SingleDeviceSessionGuard({ children }: { children: ReactNode }) {
    const [checking, setChecking] = useState(true);

    const forceSigningOutRef = useRef(false);

    /*
     * 別端末ログインを検出した場合の強制ログアウト。
     */
    const forceSignOut = useCallback(async () => {
        if (forceSigningOutRef.current) {
            return;
        }

        forceSigningOutRef.current = true;

        try {
            /*
             * 次回ログイン時には、
             * この端末を再び有効端末として登録できるようにする。
             */
            await clearLocalDeviceSessionRegistration();

            Alert.alert(
                "ログアウトしました",
                [
                    "このアカウントは別の端末でログインされました。",
                    "",
                    "再度この端末でログインすると、",
                    "こちらの端末が有効になります。",
                ].join("\n"),
            );

            await signOut();
        } catch (error) {
            console.error("[SingleDeviceSession] Force sign out error:", error);
        } finally {
            forceSigningOutRef.current = false;
        }
    }, []);

    /*
     * 初回表示時。
     */
    useEffect(() => {
        let cancelled = false;

        const initialize = async () => {
            try {
                setChecking(true);

                /*
                 * RevenueCat SDKはアプリライフサイクル中に
                 * 1回だけconfigureする。
                 */
                configureRevenueCat();

                /*
                 * Cognitoの認証済みユーザーを取得する。
                 *
                 * userIdをRevenueCat App User IDとして利用する。
                 */
                try {
                    const currentUser = await getCurrentUser();

                    await identifyRevenueCatUser(currentUser.userId);

                    console.log(
                        "[RevenueCat] Cognito user linked:",
                        currentUser.userId,
                    );
                } catch (error) {
                    /*
                     * RevenueCat側の障害だけで
                     * LocationTrackerAppへのログインを失敗させない。
                     */
                    console.error("[RevenueCat] Initialize user error:", error);
                }

                /*
                 * 既存の1アカウント1端末制御。
                 */
                const isActive = await initializeCurrentDeviceSession();

                if (cancelled) {
                    return;
                }

                if (!isActive) {
                    await forceSignOut();

                    return;
                }
            } catch (error) {
                /*
                 * SingleDeviceSession確認失敗時は
                 * これまでどおりfail-open。
                 */
                console.error("[SingleDeviceSession] Initialize error:", error);
            } finally {
                if (!cancelled) {
                    setChecking(false);
                }
            }
        };

        void initialize();

        return () => {
            cancelled = true;
        };
    }, [forceSignOut]);

    /*
     * background → foregroundへ戻ったとき、
     * この端末がまだ有効か確認する。
     */
    useEffect(() => {
        let previousState = AppState.currentState;

        const subscription = AppState.addEventListener(
            "change",
            (nextState: AppStateStatus) => {
                const wasBackground =
                    previousState === "background" ||
                    previousState === "inactive";

                previousState = nextState;

                if (!wasBackground || nextState !== "active") {
                    return;
                }

                void (async () => {
                    try {
                        const isActive = await checkCurrentDeviceSession();

                        if (!isActive) {
                            await forceSignOut();
                        }
                    } catch (error) {
                        /*
                         * 一時的なネットワークエラーでは
                         * ログアウトしない。
                         */
                        console.error(
                            "[SingleDeviceSession] Foreground check error:",
                            error,
                        );
                    }
                })();
            },
        );

        return () => {
            subscription.remove();
        };
    }, [forceSignOut]);

    /*
     * 通常signOut時にもローカルの登録状態をクリアする。
     *
     * これにより同じ端末から再ログインした場合、
     * 新しい有効端末として登録される。
     */
    useEffect(() => {
        const unsubscribe = Hub.listen("auth", ({ payload }) => {
            if (payload.event !== "signedOut") {
                return;
            }

            void clearLocalDeviceSessionRegistration();

            /*
             * Cognitoログアウト時はRevenueCat側もログアウトする。
             *
             * RevenueCatのlogOut()後は匿名ユーザーに戻る。
             * 次回ログイン時にidentifyRevenueCatUser()で
             * Cognito userIdへ再度紐付ける。
             */
            void logoutRevenueCatUser();
        });

        return unsubscribe;
    }, []);

    if (checking) {
        return (
            <View
                style={{
                    flex: 1,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: "#ffffff",
                }}
            >
                <ActivityIndicator />
            </View>
        );
    }

    return <>{children}</>;
}

function OtaUpdateChecker({ children }: { children: ReactNode }) {
    const appStateRef = useRef<AppStateStatus>(AppState.currentState);

    useEffect(() => {
        // アプリ起動時
        void checkForOtaUpdate();

        const subscription = AppState.addEventListener(
            "change",
            (nextState: AppStateStatus) => {
                const previousState = appStateRef.current;

                appStateRef.current = nextState;

                const wasBackground =
                    previousState === "background" ||
                    previousState === "inactive";

                if (!wasBackground || nextState !== "active") {
                    return;
                }

                // background → foreground 復帰時
                void checkForOtaUpdate();
            },
        );

        return () => {
            subscription.remove();
        };
    }, []);

    return <>{children}</>;
}

function AppTourProvider({ children }: { children: ReactNode }) {
    const insets = useSafeAreaInsets();

    return (
        <TourProvider
            tours={appTours}
            insets={insets}
            storage={AsyncStorage}
            colorScheme="light"
            overlayTapBehavior="skip"
            tooltipComponent={GlobalGuidewayTooltip}
            theme={{
                labels: {
                    next: "次へ",
                    back: "戻る",
                    skip: "スキップ",
                    done: "完了",
                },
            }}
        >
            {children}
        </TourProvider>
    );
}

function StartupCleanupGate({ children }: { children: ReactNode }) {
    const [cleanupCompleted, setCleanupCompleted] = useState(false);

    useEffect(() => {
        let cancelled = false;

        const initialize = async () => {
            try {
                /*
                 * 過去版で無制限に蓄積された
                 * Background task stage診断を削除する。
                 *
                 * Authenticator表示前に実行することで、
                 * AsyncStorage肥大化による認証失敗から
                 * 自己回復できるようにする。
                 */
                await cleanupLegacyBackgroundTaskStageDiagnosticsOnce();
            } catch (error) {
                /*
                 * cleanup失敗だけでアプリ起動を止めない。
                 */
                console.error(
                    "[StartupCleanup] Background task stage cleanup failed:",
                    error,
                );
            } finally {
                if (!cancelled) {
                    setCleanupCompleted(true);
                }
            }
        };

        void initialize();

        return () => {
            cancelled = true;
        };
    }, []);

    if (!cleanupCompleted) {
        return (
            <View
                style={{
                    flex: 1,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: "#ffffff",
                }}
            >
                <ActivityIndicator />
            </View>
        );
    }

    return <>{children}</>;
}

function AppContent() {
    return (
        <SafeAreaProvider>
            <AppTourProvider>
                <OtaUpdateChecker>
                    <SingleDeviceSessionGuard>
                        <RootNavigator />
                    </SingleDeviceSessionGuard>
                </OtaUpdateChecker>
            </AppTourProvider>
        </SafeAreaProvider>
    );
}

export default function App() {
    return (
        <StartupCleanupGate>
            <Authenticator.Provider>
                <StatusBar
                    style="dark"
                    hidden={false}
                    backgroundColor="#ffffff"
                    translucent={false}
                />

                <Authenticator
                    signUpAttributes={["name"]}
                    services={authenticatorServices}
                    components={authenticatorComponents}
                >
                    <AppContent />
                </Authenticator>
            </Authenticator.Provider>
        </StartupCleanupGate>
    );
}

const styles = StyleSheet.create({
    guidewayTooltip: {
        width: "100%",
        maxWidth: 320,

        padding: 16,

        borderRadius: 16,

        backgroundColor: "#ffffff",

        shadowColor: "#000000",
        shadowOffset: {
            width: 0,
            height: 3,
        },
        shadowOpacity: 0.16,
        shadowRadius: 8,

        elevation: 8,
    },

    guidewayTooltipTitle: {
        marginBottom: 8,

        color: "#203f4f",

        fontSize: 17,
        fontWeight: "700",
    },

    guidewayTooltipBody: {
        color: "#526772",

        fontSize: 14,
        lineHeight: 21,
    },

    guidewayProgressRow: {
        marginTop: 12,

        alignItems: "center",
        justifyContent: "center",
    },

    guidewayProgressText: {
        color: "#78909c",

        fontSize: 13,
        fontWeight: "700",
    },

    guidewayButtonRow: {
        marginTop: 14,

        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
    },

    guidewayNavigationButtons: {
        flexDirection: "row",
        alignItems: "center",

        gap: 8,
    },

    guidewaySkipButton: {
        minHeight: 38,

        paddingHorizontal: 10,

        alignItems: "center",
        justifyContent: "center",
    },

    guidewaySkipButtonText: {
        color: "#71838c",

        fontSize: 13,
        fontWeight: "600",
    },

    guidewayBackButton: {
        minHeight: 38,

        paddingHorizontal: 14,

        alignItems: "center",
        justifyContent: "center",

        borderWidth: 1,
        borderColor: "#cfdce1",
        borderRadius: 9,

        backgroundColor: "#ffffff",
    },

    guidewayBackButtonText: {
        color: "#405d69",

        fontSize: 13,
        fontWeight: "700",
    },

    guidewayNextButton: {
        minHeight: 38,

        paddingHorizontal: 17,

        alignItems: "center",
        justifyContent: "center",

        borderRadius: 9,

        backgroundColor: "#0e9384",
    },

    guidewayNextButtonText: {
        color: "#ffffff",

        fontSize: 13,
        fontWeight: "700",
    },

    guidewayButtonPressed: {
        opacity: 0.72,
    },
});
