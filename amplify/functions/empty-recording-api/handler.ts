import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { accessDb, accessTable, getRow, scanRows, tables } from "../share-group-api/groupAccessStore";
import { sessionLifecycleKey } from "../share-group-api/sessionLifecycleFence";
import { indexTable, sessionIndexReady, sessionLogKey } from "../share-group-api/sessionLogIndex";

// This check never creates a fence or deletes cloud records. The client only
// closes its local save receipt. Late arrivals remain available for recovery.
async function canDismissEmptyRecording(userId: string, sessionId: string): Promise<boolean> {
    if (await getRow(accessTable("ACCOUNT_DELETION_TABLE_NAME"), { userId })) return false;
    if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 1024)
        throw new Error("セッションIDが不正です。");
    if (!await sessionIndexReady()) throw new Error("セッション索引の準備が完了していません。");

    const id = `recording-session:${userId}:${sessionId}`;
    const query = await accessDb.send(new QueryCommand({
        TableName: indexTable()!,
        KeyConditionExpression: "sessionKey = :key",
        ExpressionAttributeValues: { ":key": sessionLogKey(userId, sessionId) },
        ConsistentRead: true,
        Limit: 1,
    }));
    if (!query.Items || query.Items.length > 0 || query.LastEvaluatedKey) return false;
    if (await getRow(tables.sessions(), { id })) return false;
    const legacy = await scanRows(tables.sessions(),
        row => row.userId === userId && row.recordingSessionId === sessionId);
    if (legacy.length > 0) return false;
    const [lifecycle, operation] = await Promise.all([
        getRow(tables.operations(), { recordingSessionRecordId: sessionLifecycleKey(userId, sessionId) }),
        getRow(tables.operations(), { recordingSessionRecordId: id }),
    ]);
    return !lifecycle && !operation;
}

export async function handler(event: {
    identity?: { sub?: string };
    arguments: { recordingSessionId: string };
}): Promise<boolean> {
    const userId = event.identity?.sub;
    if (typeof userId !== "string" || !userId) throw new Error("ログインが必要です。");
    return canDismissEmptyRecording(userId, event.arguments.recordingSessionId);
}
