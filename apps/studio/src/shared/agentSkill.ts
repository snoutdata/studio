/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * The snout-plugin agent skill for an agent the user runs themselves (Settings, Agent access, Skill).
 * The agent console has no skill (its agents use the one-tool MCP);
 * this is the one a user installs once, for one agent, globally or in one project, or copies by
 * hand, and may edit in Settings.
 */

/** The agents the Skill tab installs for. "other" is the shared `.agents/skills` folder, which
 *  Codex and opencode read too (checked 2026-12-05, codex-cli 0.167.0, opencode 1.19.5). */
export const SKILL_AGENTS = ['claude', 'codex', 'opencode', 'other'] as const;
export type SkillAgent = typeof SKILL_AGENTS[number];

export type SkillScope = 'global' | 'project';

/** One installed copy: the skill's own folder (`.../skills/snout-plugin`). */
export interface SkillInstall {
	agent: SkillAgent;
	scope: SkillScope;
	dir: string;
}

/** What the Copy buttons give, for an agent the app does not install for. */
export interface SkillTexts {
	/** The whole SKILL.md. */
	instructions: string;
	/** One paragraph, for an agent that reads no skills. */
	prompt: string;
}

export interface AgentSkillStatus {
	installs: SkillInstall[];
	/** Where a global install goes, per agent: shown before the user installs. */
	globalDirs: Record<SkillAgent, string>;
	texts: SkillTexts;
	/** The app's own SKILL.md per agent, as an install would write it. */
	defaults: Record<SkillAgent, string>;
	/** Installs whose SKILL.md differs from the app's own: the user edited it. */
	edited: string[];
}

/** Why an install or a removal did not happen; the renderer words it. */
export type SkillErrorCode = 'taken' | 'pickAgain' | 'notInstalled' | 'nameChanged' | 'failed';

export class SkillError extends Error {
	constructor(public readonly code: SkillErrorCode, detail: string) {
		super(detail);
	}
}

/** An install or a removal: the new state, and what went wrong if it did. */
export interface AgentSkillAnswer {
	status: AgentSkillStatus;
	error?: { code: SkillErrorCode; detail: string };
}

/** Who the approval card and the audit name, per agent. */
export const SKILL_CLIENT: Record<SkillAgent, string> = {
	claude: 'Claude Code',
	codex: 'Codex',
	opencode: 'opencode',
	other: 'Agent',
};
