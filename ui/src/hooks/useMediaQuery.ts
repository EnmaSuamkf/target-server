import { useCallback, useSyncExternalStore } from "react";

/**
 * Live result of a CSS media query (e.g. PHONE_QUERY from lib/breakpoints.ts).
 * Re-renders when the viewport crosses the query, so components can swap
 * markup at the same breakpoint the stylesheet uses.
 */
export function useMediaQuery(query: string): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			if (typeof window === "undefined") return () => {};
			const mql = window.matchMedia(query);
			mql.addEventListener("change", onChange);
			return () => mql.removeEventListener("change", onChange);
		},
		[query],
	);
	const getSnapshot = useCallback(
		() => (typeof window === "undefined" ? false : window.matchMedia(query).matches),
		[query],
	);
	return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
