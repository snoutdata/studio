/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { LocalMcpServer, type McpConnectionRef, type McpServerDeps } from './mcpServer';
import { CAPABILITY_DATA, IMPLICIT_CONNECTIONS, type CapabilityResult, type CapabilitySpec } from '../shared/capabilities';
import type { DatabaseSchema } from '../shared/schema';
import type { ToolAuditRecord } from '../shared/engine';
import { ONE_TOOL_NAME } from '../shared/agentHouseRules';
import { BAD_BEARER_LIMIT } from './mcpServer';
import { installSkill, refreshSkillFiles } from './agentSkill';

/*
 * The three doors to the agent tool core: the full MCP list, the
 * one-tool MCP form and the UTCP/HTTP API. They are thin adapters over one core, so every call,
 * every refusal and every approval must come out the same through each; these tests hold them to
 * it, and hold the API to the same auth as MCP.
 */

const TOKEN = 'api-test-token';
const MARKER = 'ada@example.com-SECRET';
const SHOWN: McpConnectionRef = { id: 'dev-1', label: 'Local dev', driver: 'postgres', allowed: true, writes: false, readOnlyBy: 'the statement check' };
const HIDDEN: McpConnectionRef = { id: 'prod-1', label: 'Billing prod', driver: 'postgres', allowed: false, writes: false, readOnlyBy: 'the statement check' };
const SCHEMA_ONLY: McpConnectionRef = { id: 'hr-1', label: 'HR', driver: 'postgres', allowed: true, writes: false, readOnlyBy: 'the statement check' };

const SCHEMA: DatabaseSchema = {
	tables: [{ schema: 'public', name: 'orders', kind: 'table', columns: [{ name: 'id', dataType: 'int', nullable: false }] }],
} as unknown as DatabaseSchema;

type Door = 'mcp' | 'one' | 'api';
const DOORS: Door[] = ['mcp', 'one', 'api'];

interface Outcome {
	text: string;
	isError: boolean;
}

/** One agent on one door: it initializes (MCP) or names itself (API), then calls tools. */
class Agent {
	private session: string | null = null;

	constructor(private readonly port: number, readonly door: Door, readonly name: string) {}

	private async post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
		return fetch(`http://127.0.0.1:${this.port}${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers },
			body: JSON.stringify(body),
		});
	}

	private mcpPath(): string {
		return this.door === 'one' ? '/mcp?tools=one' : '/mcp';
	}

	async connect(): Promise<string | undefined> {
		if (this.door === 'api') {
			return undefined;
		}
		const res = await this.post(this.mcpPath(), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: this.name } } });
		this.session = res.headers.get('mcp-session-id');
		const json = await res.json() as { result: { instructions: string } };
		return json.result.instructions;
	}

	async call(tool: string, args: Record<string, unknown>): Promise<Outcome> {
		if (this.door === 'api') {
			const res = await this.post(`/api/${tool}`, args, { 'x-snoutdata-client': this.name });
			const text = await res.text();
			return res.status === 200 ? { text: text.replace(/\n$/, ''), isError: false } : { text: (JSON.parse(text) as { error: string }).error, isError: true };
		}
		const params = this.door === 'one' ? { name: ONE_TOOL_NAME, arguments: { tool, arguments: args } } : { name: tool, arguments: args };
		const res = await this.post(this.mcpPath(), { jsonrpc: '2.0', id: 2, method: 'tools/call', params }, this.session ? { 'mcp-session-id': this.session } : {});
		const json = await res.json() as { result: { content: { text: string }[]; isError: boolean } };
		return { text: json.result.content[0].text, isError: json.result.isError };
	}
}

interface Harness {
	port: number;
	audited: { record: ToolAuditRecord; client: string }[];
	invokedBy: string[];
	stop(): Promise<void>;
}

async function serve(over: Partial<McpServerDeps> = {}): Promise<Harness> {
	const audited: Harness['audited'] = [];
	const invokedBy: string[] = [];
	const server = new LocalMcpServer({
		serverInfo: { name: 'snoutdata', version: '9.9.9' },
		token: () => TOKEN,
		connections: () => [SHOWN, HIDDEN, SCHEMA_ONLY],
		resolveSchema: async () => SCHEMA,
		execute: async () => ({ ok: true, result: { fields: [{ name: 'n' }], rows: [[1]], rowCount: 1, durationMs: 1 } }) as never,
		log: () => undefined,
		audit: (record, client) => audited.push({ record, client }),
		dataAccess: (id) => (id === SCHEMA_ONLY.id ? 'schema' : undefined),
		invokeCapability: async (_name, _args, client) => {
			invokedBy.push(client);
			return { ok: false, error: 'The user said no.', declined: true } as unknown as CapabilityResult;
		},
		resolveCapabilityConnections: async () => ({ ok: true, connectionIds: [HIDDEN.id] }) as CapabilityResult,
		capabilities: () => [
			{ name: 'open_query_tab', description: 'Open a tab.', parameters: { type: 'object', properties: { sql: { type: 'string', description: 'The SQL.' } } }, domain: 'editor', mutates: true, implicitConnection: 'none', returnsData: 'none' },
			{ name: 'run_current', description: 'Run the tab.', parameters: { type: 'object', properties: {} }, domain: 'editor', mutates: true, implicitConnection: 'activeTab', returnsData: 'none' },
		] as CapabilitySpec[],
		...over,
	});
	const port = await server.start(0);
	return { port, audited, invokedBy, stop: () => server.stop() };
}

/** Run one call through every door, as a separate agent each, and return the outcomes. */
async function throughEveryDoor(h: Harness, tool: string, args: Record<string, unknown>): Promise<Record<Door, Outcome>> {
	const out = {} as Record<Door, Outcome>;
	for (const door of DOORS) {
		const agent = new Agent(h.port, door, `agent-${door}`);
		await agent.connect();
		out[door] = await agent.call(tool, args);
	}
	return out;
}

function assertSame(outcomes: Record<Door, Outcome>, label: string): void {
	assert.deepEqual(outcomes.one, outcomes.mcp, `${label}: the one-tool form differs from MCP`);
	assert.deepEqual(outcomes.api, outcomes.mcp, `${label}: the API differs from MCP`);
}

test('every door answers a call, and every kind of refusal, with the same words', async () => {
	const h = await serve();
	try {
		const cases: [string, string, Record<string, unknown>, boolean][] = [
			['a call that succeeds', 'list_tables', { connection: 'Local dev' }, false],
			['a connection not exposed', 'list_tables', { connection: 'Billing prod' }, true],
			['a data-access refusal', 'run_query', { connection: 'HR', sql: 'select 1' }, true],
			['a write without a grant', 'run_query', { connection: 'Local dev', sql: 'delete from orders' }, true],
			['a "no" on the card', 'open_query_tab', { sql: 'select 1' }, true],
			['an implicit connection not exposed', 'run_current', {}, true],
		];
		for (const [label, tool, args, isError] of cases) {
			const outcomes = await throughEveryDoor(h, tool, args);
			assertSame(outcomes, label);
			assert.equal(outcomes.mcp.isError, isError, `${label}: isError`);
		}
	} finally {
		await h.stop();
	}
});

test('every door leaves the same audit record, apart from its origin and its callId', async () => {
	const h = await serve();
	try {
		await throughEveryDoor(h, 'list_tables', { connection: 'Local dev' });
		const [mcp, one, api] = h.audited;
		// The duration is the clock's, so a millisecond's tick can tell two doors apart.
		const strip = (r: ToolAuditRecord): Partial<ToolAuditRecord> => ({ ...r, origin: undefined, callId: undefined, durationMs: undefined });
		assert.deepEqual(strip(one.record), strip(mcp.record));
		assert.deepEqual(strip(api.record), strip(mcp.record));
		assert.equal(mcp.record.origin, 'mcp');
		assert.equal(one.record.origin, 'mcp');
		assert.equal(api.record.origin, 'api');
		assert.match(api.record.callId, /^api-/);
		assert.deepEqual(h.audited.map((a) => a.client), ['agent-mcp', 'agent-one', 'agent-api'], 'each record names the agent that asked');
	} finally {
		await h.stop();
	}
});

test('an approval card names the agent that is asking, on every door', async () => {
	const h = await serve();
	try {
		await throughEveryDoor(h, 'open_query_tab', { sql: 'select 1' });
		assert.deepEqual(h.invokedBy, ['agent-mcp', 'agent-one', 'agent-api']);
	} finally {
		await h.stop();
	}
});

test('no classification hands a hidden connection on through any door', async () => {
	for (const implicitConnection of IMPLICIT_CONNECTIONS) {
		for (const returnsData of CAPABILITY_DATA) {
			for (const ok of [true, false]) {
				const spec = { name: 'probe', description: 'A probe.', parameters: { type: 'object', properties: {} }, domain: 'probe', mutates: false, implicitConnection, returnsData } as CapabilitySpec;
				const data = implicitConnection === 'perItem' ? [{ message: MARKER, connectionId: HIDDEN.id }] : { detail: MARKER };
				const result = (ok
					? { ok: true, summary: MARKER, data, dataConnectionId: HIDDEN.id }
					: { ok: false, summary: MARKER, error: MARKER, errorFromDatabase: true, dataConnectionId: HIDDEN.id }) as CapabilityResult;
				const h = await serve({ capabilities: () => [spec], invokeCapability: async () => result });
				try {
					const outcomes = await throughEveryDoor(h, 'probe', {});
					assertSame(outcomes, `${implicitConnection}/${returnsData}/${ok}`);
					// A capability that hands back nothing from a database may say what it likes about itself;
					// one that does may hand on nothing from a connection the user has not exposed.
					for (const door of returnsData === 'none' ? [] : DOORS) {
						assert.ok(!outcomes[door].text.includes(MARKER), `${implicitConnection}/${returnsData}/${ok}: leaked through ${door}`);
					}
				} finally {
					await h.stop();
				}
			}
		}
	}
});

test('the bare manual lists domains only, never a tool, and stays small', async () => {
	const h = await serve();
	try {
		const res = await fetch(`http://127.0.0.1:${h.port}/manual`, { headers: { authorization: `Bearer ${TOKEN}` } });
		const text = await res.text();
		assert.equal(res.status, 200);
		assert.match(text, /- database: /);
		assert.match(text, /- editor: /);
		for (const tool of ['list_tables', 'run_query', 'open_query_tab', 'list_app_actions']) {
			assert.ok(!text.includes(tool), `the bare manual names ${tool}`);
		}
		// About 18 domains at one line each: a new domain may add a line, never a list.
		assert.ok(text.length < 2_000, `the bare manual is ${text.length} characters`);

		const one = new Agent(h.port, 'one', 'agent-one');
		await one.connect();
		const viaTool = await one.call('manual', {});
		assert.equal(viaTool.text.split('\n').slice(1).join('\n'), text.trim().split('\n').slice(1).join('\n'), 'the one tool lists the same domains');
	} finally {
		await h.stop();
	}
});

test("a domain's manual lists its tools, tagged, with their arguments; an unknown domain is a 404", async () => {
	const h = await serve();
	try {
		const get = (q: string): Promise<Response> => fetch(`http://127.0.0.1:${h.port}/manual${q}`, { headers: { authorization: `Bearer ${TOKEN}` } });
		const db = await (await get('?domain=database')).text();
		assert.match(db, /- run_query \[change\]: /);
		assert.match(db, /- list_tables \[read\]: /);
		assert.match(db, / {2}connection \(string, required\)/);
		assert.ok(!db.includes('open_query_tab'), "another domain's tool is not listed");
		const editor = await (await get('?domain=editor')).text();
		assert.match(editor, /- open_query_tab \[change\]: Open a tab\./);
		assert.equal((await get('?domain=nope')).status, 404);
	} finally {
		await h.stop();
	}
});

test('the UTCP manual names the address and token as variables, and answers one tool as a plain line', async () => {
	const h = await serve();
	try {
		const auth = { authorization: `Bearer ${TOKEN}` };
		const manual = await (await fetch(`http://127.0.0.1:${h.port}/utcp`, { headers: auth })).json() as { utcp_version: string; manual_version: string; tools: { name: string; tags: string[]; tool_call_template: { url: string; http_method: string; auth: { api_key: string; var_name: string } } }[] };
		assert.equal(manual.utcp_version, '1.0.1');
		assert.equal(manual.manual_version, '9.9.9');
		const runQuery = manual.tools.find((t) => t.name === 'run_query');
		assert.ok(runQuery);
		assert.equal(runQuery.tool_call_template.url, '${SNOUTDATA_ORIGIN}/api/run_query');
		assert.equal(runQuery.tool_call_template.http_method, 'POST');
		assert.equal(runQuery.tool_call_template.auth.api_key, 'Bearer ${SNOUTDATA_MCP_TOKEN}');
		assert.deepEqual(runQuery.tags, ['database', 'change']);
		assert.ok(!JSON.stringify(manual).includes(TOKEN), 'the token is never written into the manual');

		const line = await fetch(`http://127.0.0.1:${h.port}/utcp?tool=open_query_tab&format=line`, { headers: auth });
		assert.equal(await line.text(), 'POST /api/open_query_tab\n');
		assert.equal((await fetch(`http://127.0.0.1:${h.port}/utcp?tool=nope&format=line`, { headers: auth })).status, 404);
	} finally {
		await h.stop();
	}
});

test('an unknown tool is a 404 that points at the manual and lists nothing', async () => {
	const h = await serve();
	try {
		const res = await fetch(`http://127.0.0.1:${h.port}/api/drop_everything`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' });
		assert.equal(res.status, 404);
		const { error } = await res.json() as { error: string };
		assert.match(error, /\/manual/);
		assert.ok(!error.includes('list_tables'));

		const bad = await fetch(`http://127.0.0.1:${h.port}/api/list_tables`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{nope' });
		assert.equal(bad.status, 400);
	} finally {
		await h.stop();
	}
});

/** A request with the Host header a DNS-rebinding page would send (fetch will not set Host). */
function withHost(port: number, path: string, host: string): Promise<number> {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers: { host, authorization: `Bearer ${TOKEN}` } }, (res) => {
			res.resume();
			resolve(res.statusCode ?? 0);
		});
		req.on('error', reject);
		req.end();
	});
}

test('the API is behind the same guards as MCP, and shares its lockout', async () => {
	const h = await serve();
	try {
		const url = (path: string): string => `http://127.0.0.1:${h.port}${path}`;
		for (const path of ['/manual', '/utcp', '/api/list_connections']) {
			assert.equal((await fetch(url(path), { method: path.startsWith('/api') ? 'POST' : 'GET' })).status, 401, `${path} without a bearer`);
			assert.equal((await fetch(url(path), { headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' } })).status, 403, `${path} from a page`);
			assert.equal(await withHost(h.port, path, `evil.example:${h.port}`), 403, `${path} on a rebound host`);
		}
		// Wrong bearers on the API count toward the same lockout that then holds MCP's wrong bearers too.
		for (let i = 0; i < BAD_BEARER_LIMIT; i += 1) {
			await fetch(url('/api/list_connections'), { method: 'POST', headers: { authorization: 'Bearer guess' } });
		}
		const mcp = await fetch(url('/mcp'), { method: 'POST', headers: { authorization: 'Bearer guess', 'content-type': 'application/json' }, body: '{}' });
		assert.equal(mcp.status, 429);
		// The right token is still served.
		assert.equal((await fetch(url('/manual'), { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
	} finally {
		await h.stop();
	}
});

test('the one-tool form tells its agent to call through the one tool', async () => {
	const h = await serve({ capabilities: () => [{ name: 'show_in_app', description: 'Show.', parameters: { type: 'object', properties: {} }, domain: 'canvas', mutates: false, implicitConnection: 'none', returnsData: 'none' } as CapabilitySpec] });
	try {
		const one = new Agent(h.port, 'one', 'agent-one');
		const instructions = await one.connect();
		assert.ok(instructions?.includes(`${ONE_TOOL_NAME} with {"tool": "show_in_app"`));
		const list = await fetch(`http://127.0.0.1:${h.port}/mcp?tools=one`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
		});
		const tools = (await list.json() as { result: { tools: { name: string }[] } }).result.tools;
		assert.deepEqual(tools.map((t) => t.name), [ONE_TOOL_NAME]);
	} finally {
		await h.stop();
	}
});

/** A skill's three curl lines (the domains, one domain, a call), filled in the way an agent fills them. */
function skillCurl(skill: string): { manual: string; domain: string; call: (json: string) => string; callStdin: string } {
	const lines = skill.split('\n').filter((line) => line.startsWith('curl'));
	assert.equal(lines.length, 3, 'SKILL.md has three curl lines');
	const [manual, domain, call] = lines;
	const example = `'{"connection": "...", "sql": "..."}'`;
	assert.ok(call.includes(example));
	return {
		manual,
		domain: domain.replace('<domain>', 'database'),
		call: (json) => call.replace('<tool>', 'list_tables').replace(example, `'${json}'`),
		callStdin: call.replace('<tool>', 'list_tables').replace(example, '@-'),
	};
}

/** Run a line through the shell, as an agent's Bash tool does. Asynchronous, because the server
 *  answering it runs on this same event loop. */
function shell(command: string, input = ''): Promise<{ out: string; err: string; code: number }> {
	return new Promise((resolve) => {
		const child = execFile('/bin/sh', ['-c', command], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 10_000 }, (err, stdout, stderr) => {
			resolve({ out: stdout, err: stderr, code: err ? (typeof err.code === 'number' ? err.code : 1) : 0 });
		});
		child.stdin?.end(input);
	});
}

test('an installed skill asks for the manual and makes calls with its own curl lines, and names its agent', { skip: process.platform === 'win32' }, async () => {
	const h = await serve();
	const userDataDir = mkdtempSync(join(tmpdir(), 'snout-skill-data '));
	const home = mkdtempSync(join(tmpdir(), 'snout-skill-home '));
	const opts = { userDataDir, home, env: {} };
	try {
		const install = installSkill(opts, 'codex', 'global');
		// The port the app got is written into the installed skill.
		refreshSkillFiles(opts, `http://127.0.0.1:${h.port}`, TOKEN);
		const read = (): ReturnType<typeof skillCurl> => skillCurl(readFileSync(join(install.dir, 'SKILL.md'), 'utf8'));
		assert.match((await shell(read().manual)).out, /- database: /);
		assert.match((await shell(read().domain)).out, /- list_tables \[read\]/);
		assert.match((await shell(read().call('{"connection": "Local dev"}'))).out, /public\.orders/);
		assert.match((await shell(read().callStdin, '{"connection": "Local dev"}')).out, /public\.orders/, 'the body on standard input');
		assert.match((await shell(read().call('{"connection": "Billing prod"}'))).out, /not exposed to agents/);
		// The skill names its agent, so the record says who acted.
		assert.equal(h.audited.at(-1)?.client, 'Codex (snout-plugin)');
		// A rotated token reaches the installed skill without reinstalling it.
		refreshSkillFiles(opts, `http://127.0.0.1:${h.port}`, 'not-the-token');
		assert.doesNotMatch((await shell(read().manual)).out, /- database: /);
		// The app closed: curl cannot connect, and says so.
		await h.stop();
		refreshSkillFiles(opts, `http://127.0.0.1:${h.port}`, TOKEN);
		const closed = await shell(read().manual);
		assert.notEqual(closed.code, 0);
	} finally {
		rmSync(userDataDir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
		await h.stop().catch(() => undefined);
	}
});
