const MAP_POLL_INTERVAL_MS = 5_000;
const MAP_QUERY_TIMEOUT_MS = 60_000;

export function startMapLogPolling(load: (showLoading: boolean) => Promise<void>) {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh(showLoading: boolean): Promise<void> {
        // The loader handles its read errors. Scheduling in finally also handles rejected loads.
        try {
            await load(showLoading);
        } finally {
            if (!stopped) {
                timer = setTimeout(() => void refresh(false).catch(console.error), MAP_POLL_INTERVAL_MS);
            }
        }
    }

    void refresh(true).catch(console.error);
    return () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
    };
}

export async function awaitMapLogPage<T>(
    request: Promise<T>,
    cancel: (request: Promise<T>) => void,
): Promise<T> {
    const timer = setTimeout(() => cancel(request), MAP_QUERY_TIMEOUT_MS);
    try {
        return await request;
    } finally {
        clearTimeout(timer);
    }
}
