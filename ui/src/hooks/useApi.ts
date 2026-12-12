import { useCallback, useEffect, useState } from "react";
import { useUnauthorized } from "../components/AuthGate.tsx";

interface ApiState<T> {
	data: T | null;
	error: string | null;
}

/** The longest wait between two polls after failures. */
export const MAX_BACKOFF_MS = 60_000;

/**
 * The wait before the next poll after `failures` consecutive failures: the poll interval
 * for the first failure, then doubling each time, capped at MAX_BACKOFF_MS (or at the
 * interval itself when the interval is longer). A success resets the count to zero.
 */
export function backoffDelay(intervalMs: number, failures: number): number {
	if (failures <= 1) return intervalMs;
	return Math.max(intervalMs, Math.min(MAX_BACKOFF_MS, intervalMs * 2 ** (failures - 1)));
}

/**
 * GET a JSON endpoint. Without `intervalMs` it loads once. With it, each load is
 * scheduled `intervalMs` after the previous one finished, so one hook never has more than
 * one request in flight. Polling pauses while the tab is hidden and resumes with an
 * immediate load when it is visible again. Consecutive failures back off (backoffDelay).
 * Changing `path` or unmounting aborts the request in flight, and a response for an old
 * path is ignored. A 401 invokes `onUnauthorized` from AuthGate instead of setting an error.
 */
export function useApi<T>(path: string | null, intervalMs?: number): ApiState<T> {
	const onUnauthorized = useUnauthorized();
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!path) {
			setData(null);
			setError(null);
			return;
		}
		const target: string = path;
		const polling = Boolean(intervalMs);
		const controller = new AbortController();
		const { signal } = controller;
		let timer: number | undefined;
		let inFlight = false;
		let failures = 0;

		const hidden = () => document.visibilityState === "hidden";

		const cancelTimer = () => {
			if (timer !== undefined) {
				window.clearTimeout(timer);
				timer = undefined;
			}
		};

		const scheduleNext = (delay: number) => {
			cancelTimer();
			if (!polling || signal.aborted || hidden()) return;
			timer = window.setTimeout(() => {
				timer = undefined;
				if (!hidden()) void load();
			}, delay);
		};

		const load = async (): Promise<void> => {
			if (signal.aborted || inFlight) return;
			inFlight = true;
			let next = intervalMs ?? 0;
			try {
				const res = await fetch(target, { signal });
				if (signal.aborted) return;
				if (res.status === 401) {
					onUnauthorized?.();
				} else if (!res.ok) {
					throw new Error(`${target} → ${res.status}`);
				} else {
					const body = (await res.json()) as T;
					if (signal.aborted) return;
					setData(body);
					setError(null);
					failures = 0;
				}
			} catch (e) {
				if (signal.aborted) return;
				failures += 1;
				setError(e instanceof Error ? e.message : String(e));
				next = backoffDelay(intervalMs ?? 0, failures);
			} finally {
				inFlight = false;
			}
			if (!signal.aborted) scheduleNext(next);
		};

		const onVisibilityChange = () => {
			if (!polling || hidden() || signal.aborted || inFlight) return;
			cancelTimer();
			void load();
		};

		if (polling) document.addEventListener("visibilitychange", onVisibilityChange);
		if (!polling || !hidden()) void load();

		return () => {
			controller.abort();
			cancelTimer();
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [path, intervalMs, onUnauthorized]);

	return { data, error };
}

/** POST JSON and return the parsed body (or throw). */
export async function postJson<T>(path: string, body: unknown): Promise<{ res: Response; data: T }> {
	const res = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = (await res.json()) as T;
	return { res, data };
}

export function usePost<TBody, TResult>() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const run = useCallback(async (path: string, body: TBody): Promise<{ ok: true; data: TResult; res: Response } | { ok: false; res: Response; data: TResult }> => {
		setBusy(true);
		setError(null);
		try {
			const { res, data } = await postJson<TResult>(path, body);
			if (!res.ok) return { ok: false, res, data };
			return { ok: true, data, res };
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
			throw e;
		} finally {
			setBusy(false);
		}
	}, []);

	return { run, busy, error };
}
