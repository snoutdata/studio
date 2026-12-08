/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';

import { launchApp, closeApp, type AppHandle } from './helpers';

/*
 * Settings, Agent access, Skill: install the snout-plugin agent skill for an
 * agent the user runs themselves, for all projects or in one, see it listed, remove it, and copy the
 * prompt. The agents' homes are pointed at a scratch folder so nothing lands in the real ~/.claude.
 */

let handle: AppHandle;
const scratch = mkdtempSync(join(tmpdir(), 'snout-skill-e2e-'));
const homes = { claude: join(scratch, 'claude'), codex: join(scratch, 'codex'), xdg: join(scratch, 'xdg') };
const project = join(scratch, 'my project');

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
	mkdirSync(project, { recursive: true });
	handle = await launchApp('agent-skill', { env: { CLAUDE_CONFIG_DIR: homes.claude, CODEX_HOME: homes.codex, XDG_CONFIG_HOME: homes.xdg } });
	await handle.page.evaluate(async () => {
		await (window as unknown as { sqlApi: { mcp: { setEnabled(on: boolean): Promise<unknown> } } }).sqlApi.mcp.setEnabled(true);
	});
});

test.afterAll(async () => {
	await closeApp(handle);
	rmSync(scratch, { recursive: true, force: true });
});

test('the Skill tab installs for one agent, in a project too, and removes what it installed', async () => {
	const { page } = handle;
	await page.keyboard.press('ControlOrMeta+Shift+P');
	await page.keyboard.type('Settings');
	await page.keyboard.press('Enter');
	await expect(page.locator('.settings-page')).toBeVisible();
	await page.locator('.settings-nav-item', { hasText: 'Agent access' }).click();
	await page.locator('.agent-section-tabs .tab', { hasText: 'Skill' }).click();
	await expect(page.locator('legend', { hasText: 'Install the skill' })).toBeVisible();
	await expect(page.locator('.agent-skill-installs')).toHaveCount(0);

	// Codex, for all projects: it lands in Codex's own skills folder.
	await page.locator('fieldset.agent-skill select').selectOption('codex');
	const codexDir = join(homes.codex, 'skills', 'snout-plugin');
	await expect(page.locator('fieldset.agent-skill .field-hint').first()).toContainText(codexDir);
	await page.locator('button', { hasText: 'Install for all projects' }).click();
	const codexRow = page.locator('.agent-skill-installs li', { hasText: 'Codex' });
	await expect(codexRow).toContainText(codexDir);
	expect(existsSync(join(codexDir, 'SKILL.md'))).toBe(true);

	// The installed skill's own curl line reaches the app, with nothing of the console's environment.
	if (process.platform !== 'win32') {
		const manual = readFileSync(join(codexDir, 'SKILL.md'), 'utf8').split('\n').find((line) => line.startsWith('curl'));
		const out = execFileSync('/bin/sh', ['-c', manual ?? 'false'], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8' });
		expect(out).toMatch(/^- \w+: /m);
	}

	// Claude Code, in one project: the folder comes from the picker, stubbed here.
	await handle.app.evaluate(({ dialog }, chosen) => {
		dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
	}, project);
	await page.locator('fieldset.agent-skill select').selectOption('claude');
	await page.locator('button', { hasText: 'Install in a project' }).click();
	const projectDir = join(project, '.claude', 'skills', 'snout-plugin');
	await expect(page.locator('.agent-skill-installs li', { hasText: 'in one project' })).toContainText(projectDir);
	expect(readFileSync(join(projectDir, 'SKILL.md'), 'utf8')).toContain('-G -d domain=<domain>');

	// The SKILL.md an install writes, shown before installing; an installed one edited and saved.
	await page.locator('button', { hasText: 'Show SKILL.md' }).click();
	await expect(page.locator('.agent-skill-preview')).toContainText('name: snout-plugin');
	const projectRow = page.locator('.agent-skill-installs li', { hasText: 'in one project' });
	await projectRow.locator('button', { hasText: 'Edit' }).click();
	const editor = page.locator('.agent-skill-editor textarea');
	await expect(editor).toHaveValue(/name: snout-plugin/);
	await editor.fill(`${await editor.inputValue()}\nOnly for the Shop database.\n`);
	await page.locator('.agent-skill-editor button', { hasText: 'Save' }).click();
	await expect(page.locator('.agent-skill-editor')).toHaveCount(0);
	await expect(projectRow).toContainText('edited');
	expect(readFileSync(join(projectDir, 'SKILL.md'), 'utf8')).toContain('Only for the Shop database.');

	// The prompt for an agent that reads no skills, ready to copy.
	await expect(page.locator('.mcp-snippet').last()).toContainText('manual');
	await page.screenshot({ path: 'e2e/.results/agent-skill.png' });

	await codexRow.locator('button', { hasText: 'Remove' }).click();
	await expect(page.locator('.agent-skill-installs li', { hasText: 'Codex' })).toHaveCount(0);
	expect(existsSync(codexDir)).toBe(false);
	expect(existsSync(projectDir)).toBe(true);
	await page.locator('.settings-titlebar .icon-btn').click();
});
