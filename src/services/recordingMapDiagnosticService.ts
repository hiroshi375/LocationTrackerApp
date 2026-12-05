import { Platform } from "react-native";
import * as SQLite from "expo-sqlite";

const MAX_EVENTS = 12_000;
type DiagnosticTable = "map_diagnostic" | "route_receipt_diagnostic";
export const recordingMapDiagnosticsEnabled = Platform.OS === "android" || Platform.OS === "ios";
let connection: Promise<SQLite.SQLiteDatabase> | undefined;
let pending = Promise.resolve();
const writeFailures: Record<DiagnosticTable, number> = { map_diagnostic: 0, route_receipt_diagnostic: 0 };
const runtimeId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function open() {
    connection ??= SQLite.openDatabaseAsync("recording-map-diagnostics.db").then(async db => {
        try {
            await db.execAsync(`
                CREATE TABLE IF NOT EXISTS map_diagnostic (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    payload TEXT NOT NULL
                );
                CREATE TRIGGER IF NOT EXISTS trim_map_diagnostic
                AFTER INSERT ON map_diagnostic BEGIN
                    DELETE FROM map_diagnostic WHERE id <= NEW.id - ${MAX_EVENTS};
                END;
                CREATE TABLE IF NOT EXISTS route_receipt_diagnostic (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    payload TEXT NOT NULL
                );
                CREATE TRIGGER IF NOT EXISTS trim_route_receipt_diagnostic
                AFTER INSERT ON route_receipt_diagnostic BEGIN
                    DELETE FROM route_receipt_diagnostic WHERE id <= NEW.id - ${MAX_EVENTS};
                END;
            `);
            return db;
        } catch (error) {
            await db.closeAsync().catch(() => undefined);
            throw error;
        }
    }).catch(error => {
        connection = undefined;
        throw error;
    });
    return connection;
}

export function recordRecordingMapDiagnostic(sessionId: string, event: string, fields: object) {
    record("map_diagnostic", sessionId, event, fields);
}

export function recordRouteReceiptDiagnostic(sessionId: string | null, event: string, fields: object) {
    record("route_receipt_diagnostic", sessionId, event, fields);
}

function record(table: DiagnosticTable, sessionId: string | null, event: string, fields: object) {
    if (!recordingMapDiagnosticsEnabled) return;
    const payload = JSON.stringify({ atMs: Date.now(), runtimeId, platform: Platform.OS, sessionId, event, ...fields });
    pending = pending.then(async () => {
        const db = await open();
        await db.runAsync(`INSERT INTO ${table} (payload) VALUES (?)`, payload);
    }).catch(() => { writeFailures[table]++; });
}

async function readSection(table: DiagnosticTable, title: string): Promise<string> {
    const heading = `\n===== ${title} (JSONL v1) =====\n`;
    try {
        const db = await open();
        const rows = await db.getAllAsync<{ id: number; payload: string }>(
            `SELECT id, payload FROM ${table} ORDER BY id`,
        );
        if (!rows.length && !writeFailures[table]) return "";
        const metadata = { event: "retention", maxEvents: MAX_EVENTS, retainedEvents: rows.length,
            firstSequence: rows[0]?.id ?? null, lastSequence: rows.at(-1)?.id ?? null,
            writeFailuresThisRuntime: writeFailures[table] };
        return heading + [JSON.stringify(metadata), ...rows.map(row => row.payload)].join("\n");
    } catch {
        return heading + JSON.stringify({ event: "read-error", writeFailuresThisRuntime: writeFailures[table] });
    }
}

export async function readRecordingMapDiagnosticSection(): Promise<string> {
    if (!recordingMapDiagnosticsEnabled) return "";
    await pending;
    const map = await readSection("map_diagnostic", "LIVE RECORDING MAP");
    const receipts = await readSection("route_receipt_diagnostic", "ANDROID ROUTE RECEIPTS");
    return map + receipts;
}
