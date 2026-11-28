import { useEffect, useState } from "react";
import { parseMaxRecoveries } from "../lib/recovery.ts";
import { Field } from "./Field.tsx";

/**
 * The Failure recovery controls of a step form: the "Recover on failure" toggle
 * and its "Max recoveries" budget (default 1, min 0). The budget is only active
 * while the toggle is on, like the hub's own step editor. Shared by the remote
 * workflow step editor and the template step editor; `toggleClassName` lets each
 * keep its own checkbox styling.
 */
export function RecoveryFields({
	recoverOnFailure,
	maxRecoveries,
	onChange,
	toggleClassName = "sync-toggle",
	disabled = false,
}: {
	recoverOnFailure: boolean;
	maxRecoveries: number;
	onChange: (next: { recoverOnFailure: boolean; maxRecoveries: number }) => void;
	toggleClassName?: string;
	disabled?: boolean;
}): React.JSX.Element {
	// The field's own text, so a half-typed value (a cleared field) is not
	// rewritten under the cursor. The number it means is what the form keeps.
	const [text, setText] = useState(String(maxRecoveries));
	useEffect(() => {
		setText((current) => (parseMaxRecoveries(current) === maxRecoveries ? current : String(maxRecoveries)));
	}, [maxRecoveries]);
	return (
		<div className="recovery-fields" data-recovery-fields>
			<Field
				label="Recover on failure"
				hint="If this step fails for good, a recovery agent reads why, changes the workflow's plan (never the code) and relaunches it, or gives up."
			>
				{(props) => (
					<label className={toggleClassName}>
						<input
							{...props}
							type="checkbox"
							disabled={disabled}
							checked={recoverOnFailure}
							onChange={(e) => onChange({ recoverOnFailure: e.target.checked, maxRecoveries })}
							data-recover-on-failure
						/>
						Recover on failure
					</label>
				)}
			</Field>
			<Field
				label="Max recoveries"
				hint="How many times a recovery may run for this step. Only editable with Recover on failure on."
			>
				{(props) => (
					<input
						{...props}
						type="number"
						className="input"
						min={0}
						step={1}
						disabled={disabled || !recoverOnFailure}
						value={text}
						onChange={(e) => {
							setText(e.target.value);
							onChange({ recoverOnFailure, maxRecoveries: parseMaxRecoveries(e.target.value) });
						}}
						title="How many times a recovery may run for this step. Only editable with Recover on failure on."
						data-max-recoveries
					/>
				)}
			</Field>
		</div>
	);
}
