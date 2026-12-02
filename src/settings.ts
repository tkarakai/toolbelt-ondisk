// The person's settings and decisions: what to keep, what not to suggest for a while.
export type Settings = {
	/** Folders with git projects and worktrees. */
	projectRoots: string[];
	/** Days a worktree must be untouched before it's offered. */
	worktreeDays: number;
	/** Days a project must be untouched before its build output is offered. */
	buildDays: number;
	/** Days without use before a model copy counts as unused. */
	unusedDays: number;
	/** Days removed items stay in the holding area. */
	holdDays: number;
	/** Hours between automatic scans (0: only when asked). */
	scanHours: number;
};

export const DEFAULT_SETTINGS: Settings = {
	projectRoots: ["~/dev", "~/worktrees", "~/orca", "~/projects", "~/code", "~/src", "~/Developer"],
	worktreeDays: 14,
	buildDays: 30,
	unusedDays: 90,
	holdDays: 14,
	scanHours: 24,
};

export type Decisions = {
	/** Item ids the person keeps: never suggested. */
	keep: Record<string, { at: number; title: string }>;
	/** Suggestion ids not to show until a time. */
	snoozed: Record<string, { until: number; title: string }>;
	/** Imported profiles allowed to run their commands: id → revision. */
	trusted: Record<string, number>;
	/**
	 * Files OnDisk cloned so two copies share their blocks: "<kept path>|<other path>" → bytes.
	 * Clones look like separate files, so this is how they aren't suggested again.
	 */
	shared: Record<string, number>;
};

export const EMPTY_DECISIONS: Decisions = { keep: {}, snoozed: {}, trusted: {}, shared: {} };
