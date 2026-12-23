import { useId } from "react";
import type { StandaloneSettings } from "../api/types.ts";
import {
	effortChoices,
	effortHint,
	hasHubOnlySettings,
	permissionChoices,
	runnerChoices,
	sandboxChoices,
	STANDALONE_HELP,
	withStandaloneSetting,
	type StandaloneChoice,
} from "../lib/standalone.ts";
import { Field } from "./Field.tsx";

/**
 * The settings only a standalone step has: which agent runs it, on which model,
 * with which effort, with which permissions and where. Shared by the remote
 * workflow step editor and the template step editor, so the two can't drift.
 * The effort's levels follow the agent chosen; lib/standalone.ts clears one the
 * new agent does not have.
 *
 * Every setting starts as inherited from the workflow: one word, "Inherited",
 * so that it fits its picker on a phone. Permissions and sandbox only offer the
 * values that never let a step do more than its workflow, since the hub refuses
 * any other that comes from this server. One set on a hub is still shown, and
 * kept until it is changed.
 */
export function StandaloneStepFields({
	value,
	onChange,
	runners,
	runnerHint,
	models = [],
	modelHint,
	keptHint,
	disabled = false,
}: {
	value: StandaloneSettings;
	onChange: (next: StandaloneSettings) => void;
	/** The agents to offer. */
	runners: readonly string[];
	runnerHint?: string | undefined;
	/** Models to suggest; any other can be typed. */
	models?: readonly string[];
	modelHint: string;
	/** What else to say about a value that came from a hub. */
	keptHint?: string | undefined;
	disabled?: boolean;
}): React.JSX.Element {
	const modelsId = useId();
	const set = (field: keyof StandaloneSettings, next: string): void => onChange(withStandaloneSetting(value, field, next));

	const picker = (field: keyof StandaloneSettings, label: string, choices: StandaloneChoice[], hint?: string): React.JSX.Element => (
		<Field label={label} {...(hint ? { hint } : {})}>
			{(props) => (
				<select
					{...props}
					className="select"
					value={value[field] ?? ""}
					onChange={(e) => set(field, e.target.value)}
					disabled={disabled}
					data-standalone-field={field}
				>
					<option value="">Inherited</option>
					{choices.map((choice) => (
						<option key={choice.value} value={choice.value}>
							{choice.label}
						</option>
					))}
				</select>
			)}
		</Field>
	);

	return (
		<div className="standalone-fields" data-standalone-fields>
			<p className="standalone-fields__help">{STANDALONE_HELP}</p>
			<div className="standalone-fields__grid">
				{picker("standaloneRunner", "Agent", runnerChoices(runners, value.standaloneRunner), runnerHint)}
				<Field label="Model" hint={modelHint}>
					{(props) => (
						<>
							<input
								{...props}
								className="input"
								list={modelsId}
								autoComplete="off"
								spellCheck={false}
								placeholder="Inherited"
								value={value.standaloneModel ?? ""}
								onChange={(e) => set("standaloneModel", e.target.value)}
								disabled={disabled}
								data-standalone-field="standaloneModel"
							/>
							<datalist id={modelsId}>
								{models.map((model) => (
									<option key={model} value={model} />
								))}
							</datalist>
						</>
					)}
				</Field>
				{picker("standaloneEffort", "Effort", effortChoices(value.standaloneRunner, value.standaloneEffort), effortHint(value.standaloneRunner))}
				{picker("standalonePermissionMode", "Permissions", permissionChoices(value.standalonePermissionMode))}
				{picker("standaloneSandbox", "Sandbox", sandboxChoices(value.standaloneSandbox))}
			</div>
			<p className="hint" data-standalone-safe-hint>
				A step made here can't do more than its workflow, so only permissions and sandboxes that never do are offered. Set
				any other in the Target hub itself.
			</p>
			{hasHubOnlySettings(value) ? (
				<p className="hint standalone-fields__kept" data-standalone-kept>
					This step has a value set on a hub. It is kept as it is until you choose another, and can't be chosen here again
					afterwards.{keptHint ? ` ${keptHint}` : ""}
				</p>
			) : null}
		</div>
	);
}
