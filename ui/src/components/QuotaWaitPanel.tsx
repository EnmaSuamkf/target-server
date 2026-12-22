import { useEffect, useState, type ReactNode } from "react";
import type { QuotaWait } from "../api/types.ts";
import { QUOTA_NOT_REPORTED, quotaWaitPanelVisible, quotaWaitView } from "../lib/quotaWait.ts";

/** The relative times tick this often while the panel is shown, so they update without a reload. */
const TICK_MS = 1000;

/**
 * The "Quota wait" panel of a workflow held for quota (contract row S7): why it waits, what
 * blocks it, and when it was last and is next checked. It shows while `wait` is set, and is
 * gone once a refresh says there is no wait (`wait` null).
 */
export function QuotaWaitPanel({ wait, children }: { wait: QuotaWait | null | undefined; children?: ReactNode }) {
	const shown = quotaWaitPanelVisible(wait);
	const [nowMs, setNowMs] = useState(() => Date.now());
	useEffect(() => {
		if (!shown) return;
		setNowMs(Date.now());
		const timer = setInterval(() => setNowMs(Date.now()), TICK_MS);
		return () => clearInterval(timer);
	}, [shown]);
	if (!quotaWaitPanelVisible(wait)) return null;
	const view = quotaWaitView(wait, nowMs);
	return (
		<section className="quota-wait" aria-label="Quota wait" data-quota-wait>
			<header className="quota-wait__head">
				<h3>Quota wait</h3>
				{wait.pausedByOperator ? <span className="badge badge--warn">Paused by operator</span> : null}
			</header>
			<dl className="quota-wait__grid">
				<dt>Runner</dt>
				<dd>{view.runner}</dd>
				<dt>Harness</dt>
				<dd className={view.harness === QUOTA_NOT_REPORTED ? "hint" : undefined} data-harness>
					{view.harness}
				</dd>
				<dt>Model</dt>
				<dd className="mono">{view.model}</dd>
				<dt>Reason</dt>
				<dd>{view.reason}</dd>
				<dt>Usage</dt>
				<dd>
					{view.windows.length === 0 ? (
						<span className="hint">No blocking window reported</span>
					) : (
						<ul className="quota-wait__windows">
							{view.windows.map((w, i) => (
								<li key={i} className="quota-wait__window">
									<span className="badge badge--neutral">{w.kind}</span>
									{w.scope ? <span className="mono">{w.scope}</span> : null}
									<span>{w.used}</span>
									<span className="hint">{w.resets}</span>
								</li>
							))}
						</ul>
					)}
				</dd>
				<dt>Threshold</dt>
				<dd>{view.threshold}</dd>
				<dt>Effective threshold</dt>
				<dd className={view.effectiveThreshold === QUOTA_NOT_REPORTED ? "hint" : undefined} data-effective-threshold>
					{view.effectiveThreshold}
				</dd>
				<dt>Since</dt>
				<dd>{view.since}</dd>
				<dt>Last check</dt>
				<dd>{view.lastCheck}</dd>
				<dt>Next check</dt>
				<dd>
					{view.nextCheck ? (
						<>
							<span>{view.nextCheck.absolute}</span>{" "}
							<span className="quota-wait__relative">({view.nextCheck.relative})</span>
						</>
					) : (
						"—"
					)}
				</dd>
				<dt>Checks</dt>
				<dd className="mono">{view.checks}</dd>
			</dl>
			{children ? <footer className="quota-wait__actions">{children}</footer> : null}
		</section>
	);
}
