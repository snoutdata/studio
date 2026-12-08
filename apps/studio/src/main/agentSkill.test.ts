/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { HOUSE_RULE_DB_TOOLS, ONE_TOOL_NAME } from '../shared/agentHouseRules';
import { SkillError } from '../shared/agentSkill';
import { TOOLS } from './agentTools';
import { installSkill, readInstalledSkill, refreshSkillFiles, removeSkill, resetInstalledSkill, saveInstalledSkill, skillPaths, skillStatus, skillsRoot } from './agentSkill';

function withDirs(fn: (userDataDir: string, home: string) => void): void {
	const userDataDir = mkdtempSync(join(tmpdir(), 'skill-data-'));
	const home = mkdtempSync(join(tmpdir(), 'skill-home-'));
	try {
		fn(userDataDir, home);
	} finally {
		rmSync(userDataDir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
}

describe('the skill for an agent the user runs', () => {
	test('each agent gets the folder it reads skills from', () => {
		const base = { home: '/h', env: {} };
		assert.equal(skillsRoot('claude', 'global', base), join('/h', '.claude', 'skills'));
		assert.equal(skillsRoot('codex', 'global', base), join('/h', '.codex', 'skills'));
		assert.equal(skillsRoot('opencode', 'global', base), join('/h', '.config', 'opencode', 'skills'));
		assert.equal(skillsRoot('other', 'global', base), join('/h', '.agents', 'skills'));
		// The agent's own setting for its home wins over the default.
		assert.equal(skillsRoot('codex', 'global', { home: '/h', env: { CODEX_HOME: '/c' } }), join('/c', 'skills'));
		assert.equal(skillsRoot('claude', 'global', { home: '/h', env: { CLAUDE_CONFIG_DIR: '/cc' } }), join('/cc', 'skills'));
		assert.equal(skillsRoot('claude', 'project', { ...base, project: '/p' }), join('/p', '.claude', 'skills'));
		assert.equal(skillsRoot('other', 'project', { ...base, project: '/p' }), join('/p', '.agents', 'skills'));
		assert.throws(() => skillsRoot('codex', 'project', base), SkillError);
	});

	test('an install is one SKILL.md that calls the app with curl, the token in a file, never in the text', () => {
		withDirs((userDataDir, home) => {
			const opts = { userDataDir, home, env: {}, platform: 'darwin' as const };
			refreshSkillFiles(opts, 'http://127.0.0.1:7312', 'secret-token');
			const install = installSkill(opts, 'claude', 'global');
			assert.equal(install.dir, join(home, '.claude', 'skills', ONE_TOOL_NAME));
			assert.deepEqual(readdirSync(install.dir), ['SKILL.md']);
			const skill = readFileSync(join(install.dir, 'SKILL.md'), 'utf8');
			const header = skillPaths(userDataDir).header.replace(/\\/g, '/');
			assert.ok(skill.includes(`curl -sS http://127.0.0.1:7312/manual -H "@${header}" -H "x-snoutdata-client: Claude Code (snout-plugin)"`));
			assert.ok(!skill.includes('secret-token'));
			// The list is asked for, never shipped, outside the console too.
			for (const name of [...TOOLS.map((tool) => tool.name), ...HOUSE_RULE_DB_TOOLS, 'list_app_actions', 'show_in_app', 'open_query_tab', 'run_current']) {
				assert.ok(!skill.includes(name), `SKILL.md names ${name}`);
			}
			assert.ok(!skill.includes('—'));
			if (process.platform !== 'win32') {
				assert.equal(statSync(skillPaths(userDataDir).header).mode & 0o777, 0o600);
			}
			assert.equal(readFileSync(skillPaths(userDataDir).header, 'utf8'), 'Authorization: Bearer secret-token\n');
			// The port moves: every installed SKILL.md follows it.
			refreshSkillFiles(opts, 'http://127.0.0.1:7400', 'secret-token');
			assert.ok(readFileSync(join(install.dir, 'SKILL.md'), 'utf8').includes('curl -sS http://127.0.0.1:7400/manual'));
		});
	});

	test('on Windows an agent other than Claude Code gets curl.exe, with the JSON on standard input', () => {
		withDirs((userDataDir, home) => {
			const opts = { userDataDir, home, env: {}, platform: 'win32' as const };
			refreshSkillFiles(opts, 'http://127.0.0.1:7311', 'secret-token');
			const header = skillPaths(userDataDir).header.replace(/\\/g, '/');
			const codex = readFileSync(join(installSkill(opts, 'codex', 'global').dir, 'SKILL.md'), 'utf8');
			assert.ok(codex.includes(`'{"connection": "...", "sql": "..."}' | curl.exe -sS http://127.0.0.1:7311/api/<tool> -H "@${header}" -H "x-snoutdata-client: Codex (snout-plugin)" --data-binary "@-"`));
			assert.ok(!/^curl /m.test(codex));
			// Claude Code runs its commands in Git Bash on Windows: plain curl, the JSON as an argument.
			const claude = readFileSync(join(installSkill(opts, 'claude', 'global').dir, 'SKILL.md'), 'utf8');
			assert.ok(claude.includes(`curl -sS http://127.0.0.1:7311/api/<tool> -H "@${header}" -H "x-snoutdata-client: Claude Code (snout-plugin)" --data-binary '{"connection": "...", "sql": "..."}'`));
			// The Copy texts are for any other agent: the PowerShell spelling too.
			assert.match(skillStatus(opts).texts.prompt, /\| curl\.exe -sS/);
		});
	});

	test('an installed SKILL.md can be shown and edited, keeps the edit when the port moves, and resets', () => {
		withDirs((userDataDir, home) => {
			const opts = { userDataDir, home, env: {}, platform: 'darwin' as const };
			refreshSkillFiles(opts, 'http://127.0.0.1:7311', 'secret-token');
			const install = installSkill(opts, 'codex', 'global');
			const original = readInstalledSkill(opts, install.dir);
			assert.equal(original, skillStatus(opts).defaults.codex);
			assert.deepEqual(skillStatus(opts).edited, []);

			const mine = original.replace('# SnoutData Studio', '# SnoutData Studio\n\nOnly for the Shop database. Its dashboard is http://127.0.0.1:3000/shop.');
			saveInstalledSkill(opts, install.dir, mine.replace(/\n/g, '\r\n'));
			assert.equal(readInstalledSkill(opts, install.dir), mine);
			assert.deepEqual(skillStatus(opts).edited, [install.dir]);
			// The port moves: only the address changes, the edit stays.
			refreshSkillFiles(opts, 'http://127.0.0.1:7400', 'secret-token');
			const moved = readInstalledSkill(opts, install.dir);
			assert.ok(moved.includes('Only for the Shop database.'));
			assert.ok(moved.includes('curl -sS http://127.0.0.1:7400/manual'));
			assert.ok(!moved.includes('127.0.0.1:7311'));
			// A local address of the user's own stays as they wrote it.
			assert.ok(moved.includes('http://127.0.0.1:3000/shop'));

			// The name line is how the app knows the copy: an edit that drops it is refused.
			assert.throws(() => saveInstalledSkill(opts, install.dir, mine.replace(`name: ${ONE_TOOL_NAME}`, 'name: other')), (err: unknown) => err instanceof SkillError && err.code === 'nameChanged');
			assert.ok(readInstalledSkill(opts, install.dir).includes('Only for the Shop database.'));
			// Only a folder on the app's record.
			assert.throws(() => saveInstalledSkill(opts, join(home, '.ssh'), original), (err: unknown) => err instanceof SkillError && err.code === 'notInstalled');
			assert.throws(() => readInstalledSkill(opts, join(home, '.ssh')), SkillError);

			resetInstalledSkill(opts, install.dir);
			assert.equal(readInstalledSkill(opts, install.dir), skillStatus(opts).defaults.codex);
			assert.deepEqual(skillStatus(opts).edited, []);
		});
	});

	test('a copy that cannot be rewritten when the port moves is tried again at the next start', { skip: process.platform === 'win32' }, () => {
		withDirs((userDataDir, home) => {
			const opts = { userDataDir, home, env: {}, platform: 'darwin' as const };
			refreshSkillFiles(opts, 'http://127.0.0.1:7311', 'secret-token');
			const codex = join(installSkill(opts, 'codex', 'global').dir, 'SKILL.md');
			const claude = join(installSkill(opts, 'claude', 'global').dir, 'SKILL.md');
			chmodSync(codex, 0o444);
			refreshSkillFiles(opts, 'http://127.0.0.1:7400', 'secret-token');
			assert.ok(readFileSync(claude, 'utf8').includes('127.0.0.1:7400/manual'));
			assert.ok(readFileSync(codex, 'utf8').includes('127.0.0.1:7311/manual'));
			// It moves again before that copy recovers: every copy follows, the one left behind too.
			chmodSync(codex, 0o644);
			refreshSkillFiles(opts, 'http://127.0.0.1:7500', 'secret-token');
			for (const file of [codex, claude]) {
				assert.ok(readFileSync(file, 'utf8').includes('127.0.0.1:7500/manual'));
				assert.ok(!/127\.0\.0\.1:7(311|400)/.test(readFileSync(file, 'utf8')));
			}
		});
	});

	test('a folder of that name that is not ours is left alone', () => {
		withDirs((userDataDir, home) => {
			const theirs = join(home, '.codex', 'skills', ONE_TOOL_NAME);
			mkdirSync(theirs, { recursive: true });
			writeFileSync(join(theirs, 'SKILL.md'), '---\nname: something-else\n---\n');
			assert.throws(() => installSkill({ userDataDir, home, env: {} }, 'codex', 'global'), (err: unknown) => err instanceof SkillError && err.code === 'taken');
			assert.equal(readFileSync(join(theirs, 'SKILL.md'), 'utf8'), '---\nname: something-else\n---\n');
		});
	});

	test('installs are listed, a reinstall replaces, and Remove takes out only what it installed', () => {
		withDirs((userDataDir, home) => {
			const opts = { userDataDir, home, env: {} };
			const project = join(home, 'proj');
			installSkill(opts, 'claude', 'global');
			installSkill(opts, 'claude', 'global');
			const inProject = installSkill(opts, 'other', 'project', project);
			assert.equal(inProject.dir, join(project, '.agents', 'skills', ONE_TOOL_NAME));
			const status = skillStatus(opts);
			assert.equal(status.installs.length, 2);
			assert.equal(status.globalDirs.opencode, join(home, '.config', 'opencode', 'skills', ONE_TOOL_NAME));
			assert.match(status.texts.prompt, /manual/);

			removeSkill(opts, inProject.dir);
			assert.ok(!existsSync(inProject.dir));
			assert.equal(skillStatus(opts).installs.length, 1);
			assert.throws(() => removeSkill(opts, join(home, '.ssh')), (err: unknown) => err instanceof SkillError && err.code === 'notInstalled');

			// Deleted by hand: it drops out of the list rather than offering a Remove that fails.
			rmSync(join(home, '.claude'), { recursive: true, force: true });
			assert.equal(skillStatus(opts).installs.length, 0);
		});
	});
});
