import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { fetchMe } from "../api/auth.ts";
import type { AuthSession, AuthUser, PermissionCatalog } from "../api/types.ts";
import { App } from "../App.tsx";
import { DeviceApprovalPage } from "./DeviceApprovalPage.tsx";
import { LoginPage } from "./LoginPage.tsx";
import { TokenPasswordForm } from "./TokenPasswordForm.tsx";

type GateState = "checking" | "anonymous" | "signed-in";

export const UnauthorizedContext = createContext<(() => void) | null>(null);

export function useUnauthorized() {
	return useContext(UnauthorizedContext);
}

export function AuthGate() {
	const [state, setState] = useState<GateState>("checking");
	const [user, setUser] = useState<AuthUser | null>(null);
	const [catalog, setCatalog] = useState<PermissionCatalog | null>(null);
	const path = typeof location !== "undefined" ? location.pathname : "/";

	const applySession = useCallback((session: AuthSession | null) => {
		if (!session) {
			setUser(null);
			setCatalog(null);
			setState("anonymous");
			return;
		}
		setUser(session.user);
		setCatalog(session.catalog);
		setState("signed-in");
	}, []);

	const probe = useCallback(async () => {
		try {
			const session = await fetchMe();
			applySession(session);
			// The Google return lands on /login: with the session found there, the address becomes "/".
			if (session && location.pathname === "/login") history.replaceState(null, "", "/");
		} catch {
			applySession(null);
		}
	}, [applySession]);

	useEffect(() => {
		void probe();
	}, [probe]);

	const onUnauthorized = useCallback(() => {
		applySession(null);
	}, [applySession]);

	const onSignedIn = useCallback((session: AuthSession) => {
		applySession(session);
		// Signing in from the sign-in page, the setup or reset link, or a choose-organization
		// return leaves the dashboard at "/". A device-approval link keeps its own address.
		if (path === "/setup" || path === "/reset" || path === "/login" || path === "/") {
			history.replaceState(null, "", "/");
		}
	}, [applySession, path]);

	if (path === "/setup" || path === "/reset") {
		return (
			<UnauthorizedContext.Provider value={onUnauthorized}>
				<TokenPasswordForm mode={path === "/setup" ? "setup" : "reset"} onSuccess={onSignedIn} />
			</UnauthorizedContext.Provider>
		);
	}

	if (state === "checking") {
		return (
			<div className="auth-shell">
				<p className="auth-muted">Checking session…</p>
			</div>
		);
	}

	if (state === "anonymous") {
		return <LoginPage onSuccess={onSignedIn} />;
	}

	const linkMatch = /^\/link\/device\/([^/]+)$/.exec(path);
	if (linkMatch) {
		return <DeviceApprovalPage user={user!} requestId={decodeURIComponent(linkMatch[1]!)} />;
	}

	return (
		<UnauthorizedContext.Provider value={onUnauthorized}>
			{/* A sign-out reloads "/": the public page answers a visitor without a session. */}
			<App user={user!} catalog={catalog} onSignOut={() => { location.replace("/"); }} />
		</UnauthorizedContext.Provider>
	);
}
