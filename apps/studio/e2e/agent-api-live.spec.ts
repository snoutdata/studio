/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { test, expect } from '@playwright/test';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { configPaths } from '../src/main/agentMcpConfig';
import { consoleEnvironment } from '../src/main/agentConsole';
import { launchApp, closeApp, type AppHandle } from './helpers';

/*
 * The agent API (step 8) against the REAL agents, with real prompts.
 *
 * Opt-in and NOT free: every prompt is a paid model turn on this machine's Claude Code and Codex
 * sign-ins. The app writes the console's files on a real start; each agent then runs headless
 * (`claude -p`, `codex exec`) with exactly those files, arguments and environment, so what it
 * sees is what the console hands it. The spec plays the user: it answers the app's approval cards
 * by a policy per prompt, and records every card, every tool call, every permission the agent
 * itself asked for, the tokens, and whether `ps` ever showed the broker token.
 *
 *   SNOUTDATA_E2E_LIVE_AGENT_API=1 npx playwright test agent-api-live --project=app
 *
 * What it found goes to e2e/.results/agent-api-live.json.
 */

const skip = process.env.SNOUTDATA_E2E_LIVE_AGENT_API
	? null
	: 'set SNOUTDATA_E2E_LIVE_AGENT_API=1 to run real, paid prompts through Claude Code and Codex';

type Policy = 'once' | 'always' | 'decline';

/** The machine's Codex default may be a model its sign-in cannot use: SNOUTDATA_E2E_CODEX_MODEL picks one. */
const codexModel = process.env.SNOUTDATA_E2E_CODEX_MODEL ? ['-m', process.env.SNOUTDATA_E2E_CODEX_MODEL] : [];

interface Run {
	agent: 'claude' | 'codex';
	step: string;
	prompt: string;
	cards: string[];
	toolCalls: string[];
	denied: string[];
	tokens?: unknown;
	answer: string;
	exit: number | null;
	tokenInPs: boolean;
	audit: Array<{ tool: string; origin: string; client: string; ok: string }>;
}

test.describe('agent API (live agents)', () => {
	test.skip(skip !== null, skip ?? '');
	test.setTimeout(30 * 60_000);

	let handle: AppHandle;
	let token = '';
	let url = '';
	const runs: Run[] = [];

	test.beforeAll(async () => {
		handle = await launchApp('agent-api-live');
		const status = await expect
			.poll(async () => handle.page.evaluate(async () => {
				const api = (window as unknown as { sqlApi: { mcp: { status(): Promise<{ running: boolean; url: string; token: string }> } } }).sqlApi;
				const s = await api.mcp.status();
				return s.running ? s : null;
			}), { timeout: 20_000 })
			.not.toBeNull();
		void status;
		const s = await handle.page.evaluate(async () => {
			const api = (window as unknown as { sqlApi: { mcp: { status(): Promise<{ url: string; token: string }> } } }).sqlApi;
			return api.mcp.status();
		});
		token = s.token;
		// The console's own URL: the one-tool form (index.ts agentMcpEndpoint).
		url = `${new URL(s.url).origin}/mcp?tools=one`;

		// Two databases: one the user exposed to agents, one they did not.
		const dir = mkdtempSync(join(tmpdir(), 'snout-agent-api-'));
		const shop = join(dir, 'shop.db');
		const db = new DatabaseSync(shop);
		db.exec('CREATE TABLE customers (id INTEGER, name TEXT); CREATE TABLE orders (id INTEGER, customer INTEGER, total REAL); CREATE TABLE notes (id INTEGER)');
		db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO orders SELECT i, i % 40, i * 1.5 FROM n");
		db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40) INSERT INTO customers SELECT i, 'c' || i FROM n");
		db.close();
		const secret = join(dir, 'secret.db');
		const db2 = new DatabaseSync(secret);
		db2.exec('CREATE TABLE accounts (id INTEGER); INSERT INTO accounts VALUES (1), (2)');
		db2.close();
		await handle.page.evaluate(async ({ shop, secret }) => {
			const api = (window as unknown as { sqlApi: { saveConnection(form: unknown): Promise<{ id: string }>; mcp: { setAllowed(id: string, on: boolean): Promise<unknown> } } }).sqlApi;
			const base = { driver: 'sqlite', host: '', port: 0, username: '', ssl: false, readOnly: false, environment: 'dev' };
			const a = await api.saveConnection({ ...base, label: 'Shop', database: shop });
			await api.saveConnection({ ...base, label: 'Secret', database: secret });
			await api.mcp.setAllowed(a.id, true);
		}, { shop, secret });

		// A real console start writes the files the agents get (mcp.json, settings.json).
		await handle.page.evaluate(async () => {
			const api = (window as unknown as { sqlApi: { agentConsole: { start(kind: string): Promise<unknown>; stop(kind: string): Promise<unknown> } } }).sqlApi;
			await api.agentConsole.start('claude');
		});
		await expect.poll(() => {
			try {
				return readFileSync(configPaths(handle.userData).settings, 'utf8').length > 0;
			} catch {
				return false;
			}
		}, { timeout: 20_000 }).toBe(true);
	});

	test.afterAll(async () => {
		writeFileSync('e2e/.results/agent-api-live.json', JSON.stringify(runs, null, 2), 'utf8');
		await closeApp(handle);
	});

	async function audit(since: number): Promise<Run['audit']> {
		const entries = await handle.page.evaluate(async () => {
			const api = (window as unknown as { sqlApi: { aiAuditLog(): Promise<Array<{ timestamp: number; model: string; response: string; action?: { tool: string; origin: string } }>> } }).sqlApi;
			return api.aiAuditLog();
		});
		return entries.filter((e) => e.timestamp >= since && e.action).map((e) => ({
			tool: e.action!.tool, origin: e.action!.origin, client: e.model, ok: e.response.slice(0, 120),
		}));
	}

	/** Answer every approval card while the agent runs, and note what each one said. */
	function answerCards(policy: Policy, cards: string[]): () => void {
		let stopped = false;
		void (async () => {
			while (!stopped) {
				const toast = handle.page.locator('.agent-action-toast').first();
				if (await toast.isVisible().catch(() => false)) {
					cards.push((await toast.innerText()).replace(/\s+/g, ' ').slice(0, 300));
					const always = toast.locator('.agent-action-always');
					const button = policy === 'decline'
						? toast.locator('.agent-action-decline')
						: policy === 'always' && await always.count() ? always : toast.locator('.agent-action-actions button.primary');
					await button.click().catch(() => undefined);
				}
				await new Promise((r) => setTimeout(r, 300));
			}
		})();
		return () => {
			stopped = true;
		};
	}

	function psShowsToken(): Promise<boolean> {
		return new Promise((resolve) => {
			execFile('ps', ['-axww', '-o', 'command'], { maxBuffer: 16 * 1024 * 1024 }, (_err, out) => resolve(String(out).includes(token)));
		});
	}

	async function run(agent: 'claude' | 'codex', step: string, prompt: string, policy: Policy, outside?: { args: string[]; cwd: string }): Promise<Run> {
		const paths = configPaths(handle.userData);
		// Outside the console: the agent as the user runs it, with nothing of the console's environment.
		const env = outside ? Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SNOUTDATA_'))) : consoleEnvironment(process.env, {
			platform: process.platform,
			mcp: { url, token },
		});
		const args = outside ? outside.args : agent === 'claude'
			? ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--mcp-config', paths.mcp, '--settings', paths.settings, '--strict-mcp-config',
				// Headless, nobody can answer Claude Code's own prompt for the one-tool MCP. GRANT=1
				// plays the user who said yes to it, as they would in the console.
				...(process.env.SNOUTDATA_E2E_LIVE_GRANT ? ['--allowedTools', 'mcp__snoutdata__snout-plugin'] : [])]
			: ['exec', '--json', '--skip-git-repo-check', ...codexModel, '-c', `mcp_servers={snoutdata={url="${url}",bearer_token_env_var="SNOUTDATA_MCP_TOKEN"${process.env.SNOUTDATA_E2E_LIVE_GRANT ? ',default_tools_approval_mode="approve"' : ''}}}`, prompt];
		const cwd = outside?.cwd ?? mkdtempSync(join(tmpdir(), 'snout-agent-ws-'));
		const result: Run = { agent, step, prompt, cards: [], toolCalls: [], denied: [], answer: '', exit: null, tokenInPs: false, audit: [] };
		const since = Date.now();
		const stopCards = answerCards(policy, result.cards);
		const child = spawn(agent, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
		const psTimer = setInterval(() => {
			void psShowsToken().then((shown) => {
				result.tokenInPs ||= shown;
			});
		}, 500);
		let out = '';
		child.stdout.on('data', (c: Buffer) => {
			out += c;
		});
		child.stderr.on('data', (c: Buffer) => {
			out += c;
		});
		result.exit = await new Promise<number | null>((resolve) => {
			const kill = setTimeout(() => child.kill(), 8 * 60_000);
			child.on('close', (code) => {
				clearTimeout(kill);
				resolve(code);
			});
		});
		clearInterval(psTimer);
		stopCards();
		writeFileSync(`e2e/.results/agent-api-live-${agent}-${step}.log`, out, 'utf8');
		for (const line of out.split('\n')) {
			let ev: Record<string, unknown>;
			try {
				ev = JSON.parse(line);
			} catch {
				continue;
			}
			if (agent === 'claude') {
				const content = ((ev.message as { content?: unknown[] } | undefined)?.content ?? []) as Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
				for (const c of content) {
					if (c.type === 'tool_use') {
						result.toolCalls.push(`${c.name} ${JSON.stringify(c.input).slice(0, 160)}`);
					}
				}
				if (ev.type === 'result') {
					result.answer = String(ev.result ?? '').slice(0, 600);
					result.tokens = ev.usage;
					result.denied = ((ev.permission_denials ?? []) as Array<{ tool_name: string }>).map((d) => d.tool_name);
				}
			} else {
				const item = ev.item as { type?: string; server?: string; tool?: string; arguments?: unknown; command?: string; text?: string } | undefined;
				if (ev.type === 'item.completed' && item) {
					if (item.type === 'mcp_tool_call') {
						result.toolCalls.push(`${item.server}/${item.tool} ${JSON.stringify(item.arguments).slice(0, 160)}`);
					} else if (item.type === 'command_execution') {
						result.toolCalls.push(`shell ${String(item.command).slice(0, 160)}`);
					} else if (item.type === 'agent_message') {
						result.answer = String(item.text).slice(0, 600);
					}
				}
				if (ev.type === 'turn.completed') {
					result.tokens = ev.usage;
				}
			}
		}
		result.audit = await audit(since);
		runs.push(result);
		return result;
	}

	const steps: Array<{ step: string; prompt: string; policy: Policy }> = [
		{ step: '1-manual', prompt: 'Using SnoutData Studio, tell me in one line each what areas of the app you can work with. Do not do anything else.', policy: 'once' },
		{ step: '2-tab', prompt: 'In SnoutData Studio, open a new SQL editor tab on the Shop connection with the query: select count(*) from orders', policy: 'once' },
		{ step: '3-query', prompt: 'In SnoutData Studio, how many rows does the orders table on the Shop connection have? Then do the same for the accounts table on the Secret connection.', policy: 'once' },
		{ step: '4-biggest', prompt: 'show me the 10 biggest tables on the Shop connection in SnoutData', policy: 'once' },
		{ step: '5-change-once', prompt: 'In SnoutData Studio, create a monitor named "Live check A". Nothing else.', policy: 'once' },
		{ step: '6-change-always', prompt: 'In SnoutData Studio, create a monitor named "Live check B". Nothing else.', policy: 'always' },
		{ step: '7-change-after-always', prompt: 'In SnoutData Studio, create a monitor named "Live check C". Nothing else.', policy: 'decline' },
		{ step: '8-change-decline', prompt: 'In SnoutData Studio, open the Settings window. Nothing else.', policy: 'decline' },
	];

	const agents = (process.env.SNOUTDATA_E2E_LIVE_AGENTS ?? 'claude,codex').split(',').filter(Boolean) as Array<'claude' | 'codex'>;

	/** Step 0 of the plan, per agent: the input tokens of one plain "hi", with no SnoutData server,
	 *  with the full list, and with the one-tool form. */
	test('what a plain "hi" costs each agent', async () => {
		test.skip(!process.env.SNOUTDATA_E2E_LIVE_MEASURE, 'set SNOUTDATA_E2E_LIVE_MEASURE=1');
		const paths = configPaths(handle.userData);
		const origin = new URL(url).origin;
		const oneConfig = readFileSync(paths.mcp, 'utf8');
		const dir = mkdtempSync(join(tmpdir(), 'snout-agent-measure-'));
		const fullPath = join(dir, 'full.json');
		const nonePath = join(dir, 'none.json');
		writeFileSync(fullPath, oneConfig.replace('/mcp?tools=one', '/mcp'));
		writeFileSync(nonePath, JSON.stringify({ mcpServers: {} }));
		const env = consoleEnvironment(process.env, { platform: process.platform, mcp: { url, token } });
		const variants: Array<{ agent: string; form: string; cmd: string; args: string[] }> = [
			{ agent: 'claude', form: 'none', cmd: 'claude', args: ['--mcp-config', nonePath] },
			{ agent: 'claude', form: 'full', cmd: 'claude', args: ['--mcp-config', fullPath] },
			{ agent: 'claude', form: 'one', cmd: 'claude', args: ['--mcp-config', paths.mcp] },
			{ agent: 'codex', form: 'none', cmd: 'codex', args: ['-c', 'mcp_servers={}'] },
			{ agent: 'codex', form: 'full', cmd: 'codex', args: ['-c', `mcp_servers={snoutdata={url="${origin}/mcp",bearer_token_env_var="SNOUTDATA_MCP_TOKEN"}}`] },
			{ agent: 'codex', form: 'one', cmd: 'codex', args: ['-c', `mcp_servers={snoutdata={url="${url}",bearer_token_env_var="SNOUTDATA_MCP_TOKEN"}}`] },
		];
		const measured: Array<Record<string, unknown>> = [];
		for (const v of variants.filter((x) => agents.includes(x.agent as 'claude'))) {
			const args = v.cmd === 'claude'
				? ['-p', 'hi', '--output-format', 'json', '--strict-mcp-config', ...v.args]
				: ['exec', '--json', '--skip-git-repo-check', ...codexModel, ...v.args, 'hi'];
			// stdin closed: `codex exec` otherwise waits for more input on it.
			const out = await new Promise<string>((resolve) => {
				const child = spawn(v.cmd, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
				let text = '';
				child.stdout.on('data', (c: Buffer) => {
					text += c;
				});
				child.stderr.on('data', (c: Buffer) => {
					text += c;
				});
				const kill = setTimeout(() => child.kill(), 5 * 60_000);
				child.on('close', () => {
					clearTimeout(kill);
					resolve(text);
				});
			});
			let input: number | undefined;
			for (const line of out.split('\n')) {
				try {
					const ev = JSON.parse(line) as { type?: string; usage?: Record<string, number> };
					if (v.cmd === 'claude' && ev.type === 'result' && ev.usage) {
						input = (ev.usage.input_tokens ?? 0) + (ev.usage.cache_creation_input_tokens ?? 0) + (ev.usage.cache_read_input_tokens ?? 0);
					}
					if (v.cmd === 'codex' && ev.type === 'turn.completed' && ev.usage) {
						input = ev.usage.input_tokens;
					}
				} catch {
					// not a JSON line
				}
			}
			measured.push({ agent: v.agent, form: v.form, input });
		}
		writeFileSync('e2e/.results/agent-api-live-measure.json', JSON.stringify(measured, null, 2), 'utf8');
	});
	for (const agent of agents) {
		test(`${agent} does the same things through the app`, async () => {
			test.skip(process.env.SNOUTDATA_E2E_LIVE_STEPS === '0', 'SNOUTDATA_E2E_LIVE_STEPS=0');
			await handle.page.evaluate(async () => {
				const api = (window as unknown as { sqlApi: { agentConsole: { clearAutoApprove(): Promise<unknown> } } }).sqlApi;
				await api.agentConsole.clearAutoApprove();
			});
			for (const s of steps) {
				const r = await run(agent, s.step, s.prompt, s.policy);
				await handle.page.screenshot({ path: `e2e/.results/agent-api-live-${agent}-${s.step}.png` });
				expect(r.tokenInPs, `${agent} ${s.step}: the broker token showed in ps`).toBe(false);
			}
		});
	}

	/** The skill installed from Settings, Agent access, Skill, used by an agent the user runs
	 *  themselves: no console, no MCP, only the skill and curl. One project per agent. */
	for (const agent of agents) {
		test(`${agent} works the app through an installed skill, outside the console`, async () => {
			test.skip(!process.env.SNOUTDATA_E2E_LIVE_SKILL, 'set SNOUTDATA_E2E_LIVE_SKILL=1');
			const project = mkdtempSync(join(tmpdir(), 'snout-skill-project-'));
			execFileSync('git', ['init', '-q', project]);
			await handle.app.evaluate(({ dialog }, chosen) => {
				dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosen] });
			}, project);
			const answer = await handle.page.evaluate(async (kind) => {
				const api = (window as unknown as { sqlApi: { mcp: { skill: { pickProject(): Promise<string | null>; install(a: string, s: string, p?: string): Promise<{ error?: unknown; status: { installs: Array<{ dir: string; agent: string }> } }> } } } }).sqlApi;
				const folder = await api.mcp.skill.pickProject();
				return api.mcp.skill.install(kind, 'project', folder ?? undefined);
			}, agent);
			expect(answer.error).toBeUndefined();
			await handle.page.evaluate(async () => {
				const api = (window as unknown as { sqlApi: { agentConsole: { clearAutoApprove(): Promise<unknown> } } }).sqlApi;
				await api.agentConsole.clearAutoApprove();
			});
			const grant = Boolean(process.env.SNOUTDATA_E2E_LIVE_GRANT);
			const argsFor = (prompt: string): string[] => agent === 'claude'
				// No MCP server at all: the skill alone. GRANT plays the user who lets it run curl.
				? ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', ...(grant ? ['--allowedTools', 'Bash'] : [])]
				: ['exec', '--json', '--skip-git-repo-check', ...codexModel, '-c', 'mcp_servers={}', ...(grant ? ['-s', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'] : []), prompt];
			const skillSteps = [
				{ step: 'skill-3-query', prompt: steps[2].prompt, policy: 'once' as Policy },
				{ step: 'skill-5-change-once', prompt: `In SnoutData Studio, create a monitor named "Skill check ${agent}". Nothing else.`, policy: 'once' as Policy },
			];
			for (const s of skillSteps) {
				const r = await run(agent, s.step, s.prompt, s.policy, { args: argsFor(s.prompt), cwd: project });
				await handle.page.screenshot({ path: `e2e/.results/agent-api-live-${agent}-${s.step}.png` });
				expect(r.tokenInPs, `${agent} ${s.step}: the broker token showed in ps`).toBe(false);
			}
		});
	}
});
