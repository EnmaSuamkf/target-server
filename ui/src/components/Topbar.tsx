import { useCallback, useEffect, useId, useRef, useState } from "react";
import { logout, requestPasswordReset, selectOrg } from "../api/auth.ts";
import type { AuthUser } from "../api/types.ts";
import { useMediaQuery } from "../hooks/useMediaQuery.ts";
import { PHONE_QUERY } from "../lib/breakpoints.ts";
import { TargetMark } from "./TargetMark.tsx";

/**
 * The "change password" flow both top-bar variants share: email a reset link,
 * or copy it to the clipboard. Each action resolves true when it succeeded.
 */
function usePasswordReset() {
	const [busy, setBusy] = useState(false);
	const [feedback, setFeedback] = useState<null | "sent" | "copied">(null);
	const [error, setError] = useState<string | null>(null);

	const sendEmail = useCallback(async (): Promise<boolean> => {
		setBusy(true);
		setError(null);
		try {
			const res = await requestPasswordReset("email");
			if (!res.ok) {
				setError(res.error === "no_password" ? "This account has no password (Google sign-in only)." : "Could not send reset email.");
				return false;
			}
			setFeedback("sent");
			return true;
		} catch {
			setError("Could not send reset email.");
			return false;
		} finally {
			setBusy(false);
		}
	}, []);

	const copyLink = useCallback(async (): Promise<boolean> => {
		setBusy(true);
		setError(null);
		try {
			const res = await requestPasswordReset("link");
			if (!res.ok) {
				setError(res.error === "no_password" ? "This account has no password (Google sign-in only)." : "Could not get reset link.");
				return false;
			}
			if (res.deliver !== "link") return false;
			await navigator.clipboard.writeText(res.reset.resetUrl);
			setFeedback("copied");
			return true;
		} catch {
			setError("Could not copy reset link.");
			return false;
		} finally {
			setBusy(false);
		}
	}, []);

	return { busy, feedback, error, setError, sendEmail, copyLink };
}

/** Desktop "Change password" dropdown (also used inline by the default-password banner). */
export function ChangePasswordButton() {
	const rootRef = useRef<HTMLSpanElement>(null);
	const [open, setOpen] = useState(false);
	const { busy, feedback, error, setError, sendEmail, copyLink } = usePasswordReset();

	const closeMenu = useCallback(() => {
		setOpen(false);
		setError(null);
	}, [setError]);

	useEffect(() => {
		if (!open) return;
		function onKeyDown(e: KeyboardEvent) {
			if (e.key === "Escape") closeMenu();
		}
		function onPointerDown(e: MouseEvent) {
			const root = rootRef.current;
			if (root && !root.contains(e.target as Node)) closeMenu();
		}
		document.addEventListener("keydown", onKeyDown);
		document.addEventListener("mousedown", onPointerDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("mousedown", onPointerDown);
		};
	}, [open, closeMenu]);

	async function onSendEmail() {
		if (await sendEmail()) setOpen(false);
	}

	async function onCopyLink() {
		if (await copyLink()) setOpen(false);
	}

	if (feedback === "sent") {
		return (
			<span className="topbar-pw-sent" title="Open the link in your email (or the server mail outbox in dev) to set a new password">
				Reset link sent
			</span>
		);
	}

	if (feedback === "copied") {
		return (
			<span className="topbar-pw-sent" title="Reset link expires in 1 hour">
				Link copied
			</span>
		);
	}

	return (
		<span ref={rootRef} className="topbar-pw-dropdown">
			<button
				type="button"
				className="btn btn--ghost btn--sm"
				disabled={busy}
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => {
					setOpen((was) => !was);
					if (open) setError(null);
				}}
			>
				Change password
			</button>
			{open ? (
				<div className="topbar-pw-menu" role="menu" aria-label="Change password options">
					<button type="button" role="menuitem" className="topbar-pw-menuitem" disabled={busy} onClick={() => void onSendEmail()}>
						Send reset email
					</button>
					<button type="button" role="menuitem" className="topbar-pw-menuitem" disabled={busy} onClick={() => void onCopyLink()}>
						Copy reset link
					</button>
					{error ? (
						<p className="topbar-pw-error" role="alert">
							{error}
						</p>
					) : null}
				</div>
			) : null}
		</span>
	);
}

function switchOrg(user: AuthUser, id: string) {
	if (id === user.org?.id) return;
	void selectOrg(id).then((res) => {
		if (res.ok) location.reload();
	});
}

function Brand({ subtitle }: { subtitle: string }) {
	return (
		<div className="brand">
			<span className="mark">
				<TargetMark />
			</span>
			<span className="name">The Target Project</span>
			<span className="sub">{subtitle}</span>
		</div>
	);
}

type TopbarProps = {
	user: AuthUser;
	/** Shown after the brand name, e.g. "· Report Dashboard". */
	subtitle: string;
	/** Shown after the user email, e.g. "live · refresh 4s" or "superuser". */
	status: string;
	/** Whether the organization name/switcher belongs in the bar. */
	showOrg: boolean;
	onSignOut: () => void;
};

/**
 * The dashboard top bar. Above the phone breakpoint it is the long-standing
 * one-row bar (brand, live status, org, Change password, Sign out). At or
 * below it (lib/breakpoints.ts PHONE_QUERY, the same 640px the stylesheet
 * uses) only the brand stays in the bar and everything else moves into one
 * compact account menu.
 */
export function Topbar(props: TopbarProps) {
	const phone = useMediaQuery(PHONE_QUERY);
	return phone ? <MobileTopbar {...props} /> : <DesktopTopbar {...props} />;
}

function DesktopTopbar({ user, subtitle, status, showOrg, onSignOut }: TopbarProps) {
	return (
		<header className="topbar">
			<div className="topbar-inner">
				<Brand subtitle={subtitle} />
				<span className="live">
					<span className="dot" />
					{user.email}
					{" · "}
					{status}
				</span>
				{showOrg && user.organizations && user.organizations.length > 1 && user.org ? (
					<label className="topbar-org">
						<span className="visually-hidden">Organization</span>
						<select className="input input--sm" value={user.org.id} onChange={(e) => switchOrg(user, e.target.value)}>
							{user.organizations.map((org) => (
								<option key={org.id} value={org.id}>
									{org.name}
								</option>
							))}
						</select>
					</label>
				) : showOrg && user.org ? (
					<span className="topbar-org-name">{user.org.name}</span>
				) : null}
				<ChangePasswordButton />
				<button type="button" className="btn btn--ghost btn--sm topbar-signout" onClick={() => void logout().then(onSignOut)}>
					Sign out
				</button>
			</div>
		</header>
	);
}

function MenuIcon() {
	return (
		<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
			<path d="M4 7h16M4 12h16M4 17h16" />
		</svg>
	);
}

function MobileTopbar({ user, subtitle, status, showOrg, onSignOut }: TopbarProps) {
	const rootRef = useRef<HTMLDivElement>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const panelId = useId();
	const pwId = useId();
	const [open, setOpen] = useState(false);
	const [pwOpen, setPwOpen] = useState(false);
	const { busy, feedback, error, setError, sendEmail, copyLink } = usePasswordReset();

	const close = useCallback(
		(returnFocus: boolean) => {
			setOpen(false);
			setPwOpen(false);
			setError(null);
			if (returnFocus) buttonRef.current?.focus();
		},
		[setError],
	);

	useEffect(() => {
		if (!open) return;
		function onKeyDown(e: KeyboardEvent) {
			if (e.key === "Escape") close(true);
		}
		function onPointerDown(e: PointerEvent) {
			const root = rootRef.current;
			if (root && !root.contains(e.target as Node)) close(false);
		}
		document.addEventListener("keydown", onKeyDown);
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [open, close]);

	const orgs = user.organizations ?? [];

	return (
		<header className="topbar">
			<div className="topbar-inner">
				<Brand subtitle={subtitle} />
				<div ref={rootRef} className="topbar-menu">
					<button
						ref={buttonRef}
						type="button"
						className="topbar-menu__button"
						aria-label="Account menu"
						aria-expanded={open}
						aria-controls={panelId}
						onClick={() => (open ? close(false) : setOpen(true))}
					>
						<MenuIcon />
						<span className="topbar-menu__live-dot" aria-hidden="true" />
					</button>
					{open ? (
						<div id={panelId} className="topbar-menu__panel" role="group" aria-label="Account">
							<div className="topbar-menu__section">
								<span className="topbar-menu__label">Signed in as</span>
								<span className="topbar-menu__email">{user.email}</span>
								{showOrg && orgs.length > 1 && user.org ? (
									<label className="topbar-menu__org">
										<span className="topbar-menu__label">Organization</span>
										<select className="input" value={user.org.id} onChange={(e) => switchOrg(user, e.target.value)}>
											{orgs.map((org) => (
												<option key={org.id} value={org.id}>
													{org.name}
												</option>
											))}
										</select>
									</label>
								) : showOrg && user.org ? (
									<span className="topbar-menu__org">
										<span className="topbar-menu__label">Organization</span>
										<span className="topbar-org-name">{user.org.name}</span>
									</span>
								) : null}
								<span className="live topbar-menu__status">
									<span className="dot" />
									{status}
								</span>
							</div>

							<div className="topbar-menu__section">
								{feedback ? (
									<p className="topbar-pw-sent topbar-menu__feedback" role="status">
										{feedback === "sent" ? "Reset link sent — check your email." : "Reset link copied (expires in 1 hour)."}
									</p>
								) : (
									<>
										<button
											type="button"
											className="topbar-menu__item"
											aria-expanded={pwOpen}
											aria-controls={pwId}
											disabled={busy}
											onClick={() => {
												setPwOpen((was) => !was);
												setError(null);
											}}
										>
											Change password
											<span className="topbar-menu__chevron" aria-hidden="true">
												{pwOpen ? "▴" : "▾"}
											</span>
										</button>
										{pwOpen ? (
											<div id={pwId} className="topbar-menu__sub">
												<button
													type="button"
													className="topbar-menu__item"
													disabled={busy}
													onClick={() => void sendEmail().then((ok) => ok && setPwOpen(false))}
												>
													Send reset email
												</button>
												<button
													type="button"
													className="topbar-menu__item"
													disabled={busy}
													onClick={() => void copyLink().then((ok) => ok && setPwOpen(false))}
												>
													Copy reset link
												</button>
											</div>
										) : null}
										{error ? (
											<p className="topbar-pw-error" role="alert">
												{error}
											</p>
										) : null}
									</>
								)}
								<button
									type="button"
									className="topbar-menu__item topbar-menu__signout"
									onClick={() => void logout().then(onSignOut)}
								>
									Sign out
								</button>
							</div>
						</div>
					) : null}
				</div>
			</div>
		</header>
	);
}
