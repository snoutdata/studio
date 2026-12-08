/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ONE_TOOL_NAME } from '../shared/agentHouseRules';
import { SKILL_AGENTS, SKILL_CLIENT, SkillError, type AgentSkillStatus, type SkillAgent, type SkillInstall, type SkillScope, type SkillTexts } from '../shared/agentSkill';
import { headerLine, skillMd, skillPrompt, type SkillTextOptions } from './agentSkillText';
import { writePrivateFile } from './privateFile';

/*
 * The skill for an agent the user runs themselves (Settings, Agent access, Skill). It is one
 * SKILL.md: the agent calls the app's own server with curl (agentSkillText.ts, skillMd). The app keeps
 * `userData/agent-skill/api-header` (the broker token, owner-only, the same token the MCP config
 * snippet already hands out), which curl sends with `-H @file`, so a rotated token reaches every
 * install as it is. The address is written into each SKILL.md; when the port moves the app
 * changes only the address in each one, so a SKILL.md the user edited in Settings keeps the edit. On Windows every agent but Claude Code (which runs Git Bash there) gets the
 * PowerShell spelling: `curl.exe`, and the JSON on standard input.
 * Nothing of the user's own agent config is edited.
 */

export interface SkillEnv {
	userDataDir: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}

/** The app's side: the header file, the address the installs were written for, the record of installs. */
export function skillPaths(userDataDir: string): { dir: string; header: string; origin: string; installs: string } {
	const dir = join(userDataDir, 'agent-skill');
	return { dir, header: join(dir, 'api-header'), origin: join(dir, 'origin'), installs: join(dir, 'installs.json') };
}

/** The folder an agent reads skills from, globally or in a project (checked 2026-12-05: Claude Code
 *  2.1.337 reads only its own folder; Codex and opencode read their own folder and `.agents/skills`). */
export function skillsRoot(agent: SkillAgent, scope: SkillScope, base: { home: string; env: NodeJS.ProcessEnv; project?: string }): string {
	if (scope === 'project') {
		if (!base.project) {
			throw new SkillError('pickAgain', 'no project folder');
		}
		const folder = { claude: '.claude', codex: '.codex', opencode: '.opencode', other: '.agents' }[agent];
		return join(base.project, folder, 'skills');
	}
	switch (agent) {
		case 'claude': return join(base.env.CLAUDE_CONFIG_DIR || join(base.home, '.claude'), 'skills');
		case 'codex': return join(base.env.CODEX_HOME || join(base.home, '.codex'), 'skills');
		case 'opencode': return join(base.env.XDG_CONFIG_HOME || join(base.home, '.config'), 'opencode', 'skills');
		case 'other': return join(base.home, '.agents', 'skills');
	}
}

/** Before the app has run its server once the address is the default one. */
const DEFAULT_ORIGIN = 'http://127.0.0.1:7311';

function currentOrigin(userDataDir: string): string {
	try {
		return readFileSync(skillPaths(userDataDir).origin, 'utf8').trim() || DEFAULT_ORIGIN;
	} catch {
		return DEFAULT_ORIGIN;
	}
}

/** The skill's text for one agent, as it is written on this computer. */
function textOptions(opts: SkillEnv, agent: SkillAgent): SkillTextOptions {
	return {
		origin: currentOrigin(opts.userDataDir),
		header: skillPaths(opts.userDataDir).header,
		client: SKILL_CLIENT[agent],
		// Claude Code runs its commands in Git Bash on Windows; the others run PowerShell.
		windows: (opts.platform ?? process.platform) === 'win32' && agent !== 'claude',
	};
}

function readInstalls(userDataDir: string): SkillInstall[] {
	try {
		const parsed = JSON.parse(readFileSync(skillPaths(userDataDir).installs, 'utf8')) as SkillInstall[];
		return Array.isArray(parsed) ? parsed.filter((i) => SKILL_AGENTS.includes(i.agent) && typeof i.dir === 'string') : [];
	} catch {
		return [];
	}
}

function writeInstalls(userDataDir: string, installs: SkillInstall[]): void {
	const paths = skillPaths(userDataDir);
	mkdirSync(paths.dir, { recursive: true });
	writeFileSync(paths.installs, `${JSON.stringify(installs, null, 2)}\n`);
}

/** Is this folder one of ours? Only a SKILL.md naming snout-plugin is replaced or removed. */
function isOurs(dir: string): boolean {
	try {
		return readFileSync(join(dir, 'SKILL.md'), 'utf8').startsWith(`---\nname: ${ONE_TOOL_NAME}\n`);
	} catch {
		return false;
	}
}

function readSkill(dir: string): string {
	try {
		return readFileSync(join(dir, 'SKILL.md'), 'utf8');
	} catch {
		return '';
	}
}

function writeSkill(opts: SkillEnv, install: SkillInstall): void {
	mkdirSync(install.dir, { recursive: true });
	writeFileSync(join(install.dir, 'SKILL.md'), skillMd(textOptions(opts, install.agent)));
}

/**
 * Keep the header file current, and every installed SKILL.md on the app's address. Called on
 * install, on every status read and whenever the token or the port changes; a no-op cost when
 * nothing is installed.
 */
export function refreshSkillFiles(opts: SkillEnv, origin: string, token: string): void {
	const paths = skillPaths(opts.userDataDir);
	writePrivateFile(paths.header, headerLine(token));
	// The address every installed SKILL.md was written for (the default one before the first run).
	const previous = currentOrigin(opts.userDataDir);
	let rewritten = true;
	if (previous !== origin) {
		for (const install of readInstalls(opts.userDataDir).filter((i) => isOurs(i.dir))) {
			const file = join(install.dir, 'SKILL.md');
			try {
				// The app's own calls at any loopback port, not only the last one recorded, so a copy left
				// behind by an earlier move catches up too; another local address the user wrote stays.
				writeFileSync(file, readFileSync(file, 'utf8').replace(/http:\/\/127\.0\.0\.1:\d+\/(?=manual\b|api\/)/g, `${origin}/`));
			} catch {
				// A folder made read-only, or removed since: the others still move.
				rewritten = false;
			}
		}
	}
	// Recorded only once every install has it, so one that could not be rewritten is tried again
	// at the next start rather than left on the old address.
	if (rewritten) {
		writePrivateFile(paths.origin, `${origin}\n`);
	}
}

/** The Copy texts, for an agent the app does not install for. */
export function skillTexts(opts: SkillEnv): SkillTexts {
	const text = textOptions(opts, 'other');
	return { instructions: skillMd(text), prompt: skillPrompt(text) };
}

export function skillStatus(opts: SkillEnv): AgentSkillStatus {
	const home = opts.home ?? homedir();
	const env = opts.env ?? process.env;
	// An install the user deleted by hand drops out of the list rather than offering a Remove that fails.
	const installs = readInstalls(opts.userDataDir).filter((i) => isOurs(i.dir));
	const globalDirs = Object.fromEntries(SKILL_AGENTS.map((agent) => [agent, join(skillsRoot(agent, 'global', { home, env }), ONE_TOOL_NAME)])) as Record<SkillAgent, string>;
	const defaults = Object.fromEntries(SKILL_AGENTS.map((agent) => [agent, skillMd(textOptions(opts, agent))])) as Record<SkillAgent, string>;
	const edited = installs.filter((i) => readSkill(i.dir) !== defaults[i.agent]).map((i) => i.dir);
	return { installs, globalDirs, texts: skillTexts(opts), defaults, edited };
}

/** Install (or update) the skill for one agent. Refuses a folder of that name that is not ours. */
export function installSkill(opts: SkillEnv, agent: SkillAgent, scope: SkillScope, project?: string): SkillInstall {
	const home = opts.home ?? homedir();
	const env = opts.env ?? process.env;
	const dir = join(skillsRoot(agent, scope, { home, env, project }), ONE_TOOL_NAME);
	if (existsSync(dir) && !isOurs(dir)) {
		throw new SkillError('taken', dir);
	}
	const install: SkillInstall = { agent, scope, dir };
	writeSkill(opts, install);
	writeInstalls(opts.userDataDir, [...readInstalls(opts.userDataDir).filter((i) => i.dir !== dir), install]);
	return install;
}

/** Remove one install: only a folder this app wrote, and only one it has on record. */
export function removeSkill(opts: SkillEnv, dir: string): void {
	const installs = readInstalls(opts.userDataDir);
	if (!installs.some((i) => i.dir === dir)) {
		throw new SkillError('notInstalled', dir);
	}
	if (isOurs(dir)) {
		rmSync(dir, { recursive: true, force: true });
	}
	writeInstalls(opts.userDataDir, installs.filter((i) => i.dir !== dir));
}

/** Whether anything is installed, so the app only keeps the files current when they are used. */
export function hasSkillInstalls(userDataDir: string): boolean {
	return readInstalls(userDataDir).length > 0;
}

/** An install on record that is still ours, or the refusal the renderer words. */
function installOnRecord(opts: SkillEnv, dir: string): SkillInstall {
	const install = readInstalls(opts.userDataDir).find((i) => i.dir === dir);
	if (!install || !isOurs(dir)) {
		throw new SkillError('notInstalled', dir);
	}
	return install;
}

/** One installed SKILL.md as it is on disk, for Settings to show and edit. */
export function readInstalledSkill(opts: SkillEnv, dir: string): string {
	installOnRecord(opts, dir);
	return readSkill(dir);
}

/**
 * Save the user's own SKILL.md over one install. The name line must stay first: it is how the app
 * knows the folder is its own (to update its address, list it, or remove it).
 */
export function saveInstalledSkill(opts: SkillEnv, dir: string, text: string): void {
	installOnRecord(opts, dir);
	const normalised = text.replace(/\r\n/g, '\n');
	if (!normalised.startsWith(`---\nname: ${ONE_TOOL_NAME}\n`)) {
		throw new SkillError('nameChanged', ONE_TOOL_NAME);
	}
	writeFileSync(join(dir, 'SKILL.md'), normalised.endsWith('\n') ? normalised : `${normalised}\n`);
}

/** Put one install back to the app's own SKILL.md. */
export function resetInstalledSkill(opts: SkillEnv, dir: string): void {
	writeSkill(opts, installOnRecord(opts, dir));
}
