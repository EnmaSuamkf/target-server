import type { StandaloneSettings } from "../api/types.ts";
import { STANDALONE_TITLE, standaloneFacts } from "../lib/standalone.ts";

/**
 * The mark of a standalone step: something solid inside a dashed frame of its
 * own, which is how the canvas draws one too (the hub's StandaloneMark).
 */
export function StandaloneMark(): React.JSX.Element {
	return (
		<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
			<rect x="2.5" y="2.5" width="19" height="19" rx="4" strokeDasharray="5 3.5" />
			<rect x="8" y="8" width="8" height="8" rx="2" fill="currentColor" stroke="none" />
		</svg>
	);
}

/** What tells a standalone step apart from the other kinds in a list. */
export function StandaloneBadge(): React.JSX.Element {
	return (
		<span className="badge badge--standalone" title={STANDALONE_TITLE} data-standalone-badge>
			<StandaloneMark />
			Standalone
		</span>
	);
}

/** What a standalone step runs with: its own value for each setting, or "inherited". Nothing for any other kind. */
export function StandaloneFacts({
	step,
	className,
}: {
	step: { kind?: string | undefined } & Partial<StandaloneSettings>;
	className: string;
}): React.JSX.Element | null {
	const facts = standaloneFacts(step);
	if (facts.length === 0) return null;
	return (
		<dl className={`standalone-facts ${className}`} data-standalone-facts aria-label="Standalone step settings">
			{facts.map((fact) => (
				<div key={fact.label} className="standalone-facts__line">
					<dt>{fact.label}</dt>
					<dd className={fact.own ? "mono" : "standalone-inherited"}>{fact.value}</dd>
				</div>
			))}
		</dl>
	);
}
