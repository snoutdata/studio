/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { DatabaseSchema } from '../shared/schema';
import type { McpLogInput } from '../shared/mcp';
import { capabilityConnectionArg, type CapabilityResult, type CapabilitySpec, type ImplicitConnection } from '../shared/capabilities';
import type { ExecuteQueryResult } from '../shared/protocol';
import type { ConnectionConfig } from '../shared/connection';
import { autoLimit, dataAccessRefusal, describeTable, effectiveDataAccess, gateValuesResult, valuesReducedBelowNeed, flavorFor, formatRows, qualified, readOnlyEnforcementFor, readOnlyError, type DataAccessLevel, type ToolAuditRecord } from '../shared/engine';

/*
 * The agent tool core: every tool an outside agent can call, and everything that decides whether
 * and how it runs (the per-connection allowlist, the data-access level, the approval card, the
 * implicit-connection pin, the audit trail and the Agent log). It knows nothing about a transport.
 * Each door (MCP's JSON-RPC in mcpServer.ts, and the UTCP/HTTP API) is a thin adapter over it, so
 * a rule added here holds on every door by construction.
 *
 * It holds no session state. Who is calling, and which capability list they were shown, travel
 * with every call as an {@link AgentCaller}: a call is always resolved against the list its own
 * caller saw, and a card always names the agent that is asking.
 */

/** Where a capability's unnamed connection comes from, for a refusal an agent can relay. */
const IMPLICIT_WHERE: Record<ImplicitConnection, string> = {
	none: 'none',
	activeTab: 'the active editor tab\'s connection',
	result: 'the connection the result on screen came from',
	lastError: 'the connection the last error came from',
	target: 'the connections of what it names',
	perItem: 'each entry\'s own connection',
};

const DEFAULT_MAX_ROWS = 200;
const MAX_MAX_ROWS = 1000;
const MAX_TABLE_LINES = 500;
const MAX_COLUMN_HITS = 200;

/** One configured connection as the server sees it (allowed = on the MCP allowlist). */
export interface McpConnectionRef {
	id: string;
	label: string;
	driver: string;
	/** The engine by name when it differs from the driver's (CockroachDB on `postgres`). */
	engine?: string;
	/** The connection's flavor id, for the read check (TiDB on `mysql-aurora` is checked strictly). */
	flavor?: string;
	environment?: string;
	readOnly?: boolean;
	allowed: boolean;
	/** Writes/DDL permitted over MCP for this connection (off by default; see McpStore.allowWrites). */
	writes: boolean;
	/** What the database itself enforces for a read on this connection (`readOnlyEnforcementFor`). */
	readOnlyBy: string;
}

/**
 * The saved connections, as the broker sees them.
 *
 * A pure function rather than a lambda in `index.ts` because of what it must keep NOT
 * doing. Every saved connection is listed the same way whatever it is and wherever it
 * came from, and `McpConnectionRef` carries no field that could say — so a database
 * imported from SnoutData Cloud reaches an agent exactly as a hand-made one does, with no branch
 * anywhere to get wrong.
 *
 * **`allowed` comes from the allowlist and from nothing else, and that is the line to
 * hold.** The broker is opt-in per connection and off by default, and it is tempting to exempt a
 * hosted database on the grounds that the user's own cloud account is not really a third party. It
 * is exactly as much a third party: an agent reading it reads the customer's data, and "zero setup"
 * for the agent console means no credential to plumb, never no permission to ask. A test asserts a
 * cloud-imported connection is not allowed by default.
 *
 * The password is not here and could not be: it lives in the keychain and is resolved in
 * main at connect time, so the broker executes queries and the agent receives rows.
 */
export function toConnectionRefs(
	configs: readonly ConnectionConfig[],
	isAllowed: (id: string) => boolean,
	isWriteAllowed: (id: string) => boolean,
): McpConnectionRef[] {
	return configs.map((c) => ({
		id: c.id,
		label: c.label,
		driver: c.driver,
		engine: flavorFor(c.driver, c.flavor)?.displayName,
		flavor: c.flavor,
		environment: c.environment,
		readOnly: c.readOnly,
		allowed: isAllowed(c.id),
		writes: isWriteAllowed(c.id),
		readOnlyBy: readOnlyEnforcementFor(c.driver, c.flavor).summary,
	}));
}

/** What the tool core needs from the rest of the app, injected so it stays electron-free. */
export interface AgentToolDeps {
	/** Every configured connection plus whether it's exposed to agents. */
	connections(): McpConnectionRef[];
	/** Ensure the connection is live, then return its cached schema (null if unavailable). */
	resolveSchema(id: string): Promise<DatabaseSchema | null>;
	/** Read the connection's schema again from the database, replacing the cached one. Absent ⇒
	 *  the schema tools answer from the cache as it is. */
	refreshSchema?(id: string): Promise<void>;
	/** Ensure the connection is live, then run one statement. `readOnly`: the statement passed the
	 *  read-only check and the database is asked to refuse writes too (`readOnlyEnforcement`). */
	execute(id: string, sql: string, options?: { readOnly?: boolean }): Promise<ExecuteQueryResult>;
	/** Record an executed agent query to the MCP log (separate from the user's query history). */
	log(entry: McpLogInput): void;
	/**
	 * Record one agent tool call to the *AI audit trail* — the same log the chat path writes to,
	 * so "every mediated action lands in one place" is true for the least-supervised path too.
	 * This is deliberately separate from {@link log}: the MCP log is the user-facing Agent log of
	 * executed SQL, while this is the audit record with origin/mutates/duration. Absent ⇒ audit
	 * recording is off.
	 * `client` is the agent's self-reported name from `initialize`.
	 */
	audit?(record: ToolAuditRecord, client: string): void;
	/** Injected clock, so audit durations are deterministic under test. Defaults to `Date.now`. */
	clock?(): number;
	/**
	 * The app's own capabilities, published by the renderer.
	 * These become TOOLS alongside the database ones, which is what lets an agent act on the app's
	 * SCREEN (open a tab, run a query into the grid, change a setting) rather than only read a
	 * database. Absent ⇒ this build exposes database tools only.
	 */
	capabilities?(): CapabilitySpec[];
	/** Run one capability in the renderer and return its result. Required for the above. `client`
	 *  is the agent's self-reported name, so an approval prompt can say who is asking.
	 *  `expectConnections`, when given, are the connections checked for this call: the app refuses
	 *  to run it if what it acts on has changed since. */
	invokeCapability?(name: string, args: Record<string, unknown>, client: string, expectConnections?: string[]): Promise<CapabilityResult>;
	/**
	 * Ask the app, WITHOUT running anything, which connections a capability would act on that the
	 * call does not name (the active tab's, the result grid's, the last error's, those of the flow or
	 * project it names), as `connectionIds`. Absent ⇒ such a capability is refused, since nobody can
	 * say whether its connection is exposed.
	 */
	resolveCapabilityConnections?(name: string, args: Record<string, unknown>, client: string): Promise<CapabilityResult>;
	/**
	 * Whether an agent may run capabilities that CHANGE the app. Default OFF: a read-only
	 * capability runs with no prompt, anything that mutates needs the user's answer. Off no longer
	 * means REFUSED: the invoker asks the user, and the card says that allowing turns the feature
	 * on. This is reported to the agent by `list_app_actions` so it knows what it is asking for.
	 * Absent ⇒ treated as off.
	 */
	allowMutatingCapabilities?(): boolean;
	/**
	 * What the AI may see of a database, the same setting the assistant obeys (Settings → AI;
	 * engine/context/dataAccess.ts). A tool that would hand the agent values the level does not
	 * allow is REFUSED rather than hidden, because the tool list is frozen at `initialize` and the
	 * user may change the level mid-session. Given a connection id, the level for that database (its
	 * own setting, else the default); with none, the default. Absent ⇒ the default level.
	 */
	dataAccess?(connectionId?: string): DataAccessLevel | undefined;
	/** The app-changing actions that already have a standing yes, so `list_app_actions` can say
	 *  which ones run without interrupting the user. Absent ⇒ none are assumed. */
	autoApprovedCapabilities?(): string[];
}

/** The UTCP revision the manual follows (the same as SnoutCode's). */
export const UTCP_VERSION = '1.0.1';
/** The variables a UTCP manual names for the address and the token, never their values. */
export const ORIGIN_VAR = 'SNOUTDATA_ORIGIN';
export const TOKEN_VAR = 'SNOUTDATA_MCP_TOKEN';

/** Who is calling, through which door, and the capability list they were shown. */
export interface AgentCaller {
	transport: 'mcp' | 'api';
	/** The agent's own name: MCP's `initialize` clientInfo, or the API's x-snoutdata-client. */
	clientName: string;
	/** The capabilities this caller resolves against: MCP's snapshot from `initialize`, else fresh. */
	catalogue: CapabilitySpec[];
}

export interface ToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	/**
	 * MCP's tool annotations. `readOnlyHint` is what a client uses to decide whether a call needs the
	 * user's approval on ITS side: Codex refuses any unannotated tool outright under `codex exec`
	 * ("requires approval, but approval policy is never"), which is how it was found (2026-09-21).
	 * They are hints about the tool, not permissions: the app still gates every change itself.
	 */
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

const READ_ONLY = { readOnlyHint: true } as const;

const CONNECTION_PROP = { connection: { type: 'string', description: 'A connection label or id, as listed by list_connections.' } };

export const TOOLS: ToolDef[] = [
	{
		name: 'list_connections',
		description: 'List the database connections this SnoutData user has exposed to agents (name, driver, environment, whether read-only). Use a name from here as the "connection" argument to the other tools.',
		inputSchema: { type: 'object', properties: {} },
		annotations: READ_ONLY,
	},
	{
		name: 'list_tables',
		description: 'List the tables and views in a connected database (names, kind, column count). Use a filter on large databases.',
		inputSchema: { type: 'object', properties: { ...CONNECTION_PROP, filter: { type: 'string', description: 'Optional case-insensitive substring to filter table names.' } }, required: ['connection'] },
		annotations: READ_ONLY,
	},
	{
		name: 'describe_table',
		description: "Get a table's columns, types, primary key, foreign keys and indexes. Call this before writing SQL against a table.",
		inputSchema: { type: 'object', properties: { ...CONNECTION_PROP, table: { type: 'string', description: 'Table name, optionally schema-qualified (e.g. "orders" or "public.orders").' } }, required: ['connection', 'table'] },
		annotations: READ_ONLY,
	},
	{
		name: 'search_columns',
		description: 'Find tables and columns whose name contains a term, across the whole schema. Useful when you do not know which table holds a field.',
		inputSchema: { type: 'object', properties: { ...CONNECTION_PROP, term: { type: 'string', description: 'Substring to search for in table and column names.' } }, required: ['connection', 'term'] },
		annotations: READ_ONLY,
	},
	{
		name: 'run_query',
		description: 'Run a single SQL statement and return the rows. Read-only by default (SELECT/WITH/SHOW/DESCRIBE/EXPLAIN); writes and DDL are refused unless the user has explicitly enabled writes for this connection. A statement is checked before it runs, and on most engines the database itself is also asked to refuse writes for that query; list_connections says what each connection enforces. Results are row-limited; pass maxRows to adjust (capped). Do not add a trailing semicolon or multiple statements.',
		inputSchema: { type: 'object', properties: { ...CONNECTION_PROP, sql: { type: 'string', description: 'One SQL statement.' }, maxRows: { type: 'number', description: `Optional row cap for SELECTs (default ${DEFAULT_MAX_ROWS}, max ${MAX_MAX_ROWS}).` } }, required: ['connection', 'sql'] },
	},
	{
		name: 'explain',
		description: 'Return the query plan for a read-only statement (runs EXPLAIN). Use before a large scan to check it before running it.',
		inputSchema: { type: 'object', properties: { ...CONNECTION_PROP, sql: { type: 'string', description: 'One read-only SQL statement to explain.' } }, required: ['connection', 'sql'] },
		annotations: READ_ONLY,
	},
];

/**
 * The agent's live view of its own permissions. Served only when this build has a capability
 * bridge, since otherwise there are no app actions for it to describe.
 */
const APP_ACTIONS_TOOL: ToolDef = {
	name: 'list_app_actions',
	description: "List everything this agent can do TO THE APP itself (open a tab, change a setting, build a monitor) and say, for each, whether it currently has the user's permission. Read-only. Anything that changes the app needs their say-so: calling such a tool asks them, in the app, and they can allow it once or for good. If app changes are switched off altogether, calling one asks them to turn that on. So \"needs permission\" means \"you have to ask\", never \"the app cannot do this\": offer the action, do not talk the user out of it. Call this rather than trusting the tool list, which is fixed when you connect and does not follow the user changing their mind.",
	inputSchema: { type: 'object', properties: {} },
	annotations: READ_ONLY,
};

export interface ToolOutput {
	text: string;
	isError?: boolean;
	/** The connection the call resolved to, carried out for the audit record. */
	connectionId?: string;
	/** The statement that actually ran, when there was one, so the log can show and reopen it. */
	sql?: string;
	/** Rows the statement returned, for the log line. */
	rowCount?: number;
	/** True when the app REFUSED the call (policy), as opposed to the call failing. A refusal is
	 *  one of the more interesting things in an agent log, so it is recorded, and marked. */
	refused?: boolean;
}

/** The domain of the built-in database tools, first in every manual. */
export const DATABASE_DOMAIN = 'database';

/**
 * What each domain holds, for the bare manual: one line each, so an agent can pick a domain without
 * being shown a single tool. A domain missing here is still listed, by name and count.
 */
const DOMAIN_PHRASES: Record<string, string> = {
	[DATABASE_DOMAIN]: 'query and inspect the databases the user exposed to agents',
	app: 'where the app stands, its shortcuts, and what the agent may change',
	connections: 'saved connections: look, test, open, add, edit, connect',
	tunnels: 'SSH tunnels: list, create, edit, delete',
	workspace: "the workspace's files: list, read, search, save, open",
	editor: 'the editor: insert SQL, open a tab, run what is in it',
	results: 'the query result on screen',
	grid: 'the results grid while it is open',
	schema: 'the table designer',
	canvas: "show the user markdown, SQL and charts in the agent's own panel",
	notifications: 'tell the user something',
	monitors: 'monitors and their widgets',
	security: 'database users, grants and policies, and proposed changes to them',
	orbit: "Orbit, the schema's 3D map",
	cloud: 'SnoutData Cloud projects and clusters',
	flows: 'Data Flows',
	settings: "the app's settings",
	logs: "the app's recent logs and its last error",
	knowledge: 'what the app remembers for the user',
};

/** One tool as a manual lists it. */
interface ManualEntry {
	tool: ToolDef;
	domain: string;
}

/** How long a schema read again here stands before a missing table may trigger another read. */
const SCHEMA_REREAD_MS = 30_000;

export class AgentToolCore {
	/** Monotonic per-process counter behind each audit record's callId. The JSON-RPC id is the
	 *  client's and can repeat across sessions, so it is not a stable key on its own. */
	private callSeq = 0;
	/** Connections an agent wrote to since their schema was last read: their cached schema may
	 *  miss what the write made (a CREATE TABLE), so the next schema tool reads it again first. */
	private readonly staleSchemas = new Set<string>();
	/** When each connection's schema was last read again here, so a run of guessed table names
	 *  does not read a large schema once per guess. */
	private readonly schemaReadAt = new Map<string, number>();

	constructor(private readonly deps: AgentToolDeps) {}

	private now(): number {
		return this.deps.clock ? this.deps.clock() : Date.now();
	}

	/** Every tool this caller can call: the database tools, then the app's (empty without a bridge). */
	toolList(caller: AgentCaller): ToolDef[] {
		return [...TOOLS, ...this.appActionTools(caller)];
	}

	/** The same tools with their domains, in the manual's order: database first, then by domain. */
	private entries(caller: AgentCaller): ManualEntry[] {
		const domains = new Map(caller.catalogue.map((spec) => [spec.name, spec.domain]));
		const entries = this.toolList(caller).map((tool) => ({
			tool,
			domain: TOOLS.includes(tool) ? DATABASE_DOMAIN : tool === APP_ACTIONS_TOOL ? 'app' : domains.get(tool.name) ?? 'app',
		}));
		const rank = (domain: string): string => (domain === DATABASE_DOMAIN ? '' : domain);
		return entries.sort((a, b) => rank(a.domain).localeCompare(rank(b.domain)));
	}

	/** The domains, in the manual's order. */
	domains(caller: AgentCaller): string[] {
		return [...new Set(this.entries(caller).map((entry) => entry.domain))];
	}

	/**
	 * The manual an agent reads, as plain text. With no domain: the domains only, one line each, and
	 * not one tool name, so the first call costs a few lines however many tools there are
	 * (2026-12-05: the tool list is asked for, never shipped). With a domain: that domain's tools,
	 * each tagged read or change, with its arguments. `ask` says, in the caller's own door, how to
	 * ask for a domain (`{"tool": "manual", "arguments": {"domain": ...}}`, `?domain=<domain>`).
	 */
	manual(caller: AgentCaller, domain: string | undefined, ask: string): ToolOutput {
		const entries = this.entries(caller);
		if (!domain) {
			const lines = this.domains(caller).map((name) => {
				const count = entries.filter((entry) => entry.domain === name).length;
				const phrase = DOMAIN_PHRASES[name];
				return `- ${name}${phrase ? `: ${phrase}` : ''} (${count})`;
			});
			return { text: `SnoutData Studio's tools, by domain. For a domain's tools and their arguments: ${ask}.\n${lines.join('\n')}` };
		}
		const wanted = domain.trim().toLowerCase();
		const inDomain = entries.filter((entry) => entry.domain === wanted);
		if (inDomain.length === 0) {
			return { text: `No domain "${domain}". The domains: ${this.domains(caller).join(', ')}.`, isError: true };
		}
		const blocks = inDomain.map(({ tool }) => {
			const tag = tool.annotations?.readOnlyHint ? 'read' : 'change';
			const args = argumentLines(tool.inputSchema);
			return `- ${tool.name} [${tag}]: ${tool.description}${args.length ? `\n${args.join('\n')}` : '\n  (no arguments)'}`;
		});
		return { text: `${wanted}: ${inDomain.length} tool(s). Arguments are one JSON object.\n${blocks.join('\n')}` };
	}

	/**
	 * The UTCP 1.0.1 manual: every tool with its inputs and the HTTP call that runs it. The address
	 * and the token are variables (`${SNOUTDATA_ORIGIN}`, `${SNOUTDATA_MCP_TOKEN}`), so nothing
	 * secret is ever written into it.
	 */
	utcpManual(caller: AgentCaller, version: string): Record<string, unknown> {
		return {
			utcp_version: UTCP_VERSION,
			manual_version: version,
			info: {
				title: 'SnoutData Studio',
				description: 'The SnoutData Studio app on this computer: the databases the user exposed to agents, and the app itself. Each tool is tagged read or change; a change asks the user in the app first.',
			},
			tools: this.entries(caller).map(({ tool, domain }) => ({
				name: tool.name,
				description: tool.description,
				inputs: tool.inputSchema,
				outputs: { type: 'string', description: "The tool's answer, as text." },
				tags: [domain, tool.annotations?.readOnlyHint ? 'read' : 'change'],
				tool_call_template: {
					call_template_type: 'http',
					name: 'snoutdata-studio',
					url: `\${${ORIGIN_VAR}}/api/${tool.name}`,
					http_method: 'POST',
					content_type: 'application/json',
					auth: { auth_type: 'api_key', api_key: `Bearer \${${TOKEN_VAR}}`, var_name: 'Authorization', location: 'header' },
				},
			})),
		};
	}

	/** One tool's call template as one plain line (`POST /api/<name>`), for a caller with no JSON parser. */
	templateLine(caller: AgentCaller, name: string): string | undefined {
		return this.toolList(caller).some((tool) => tool.name === name) ? `POST /api/${name}` : undefined;
	}

	/** Resolve a connection handle (label or id) to an exposed connection, or an error string. */
	private resolve(handle: unknown): { ref?: McpConnectionRef; error?: string } {
		const all = this.deps.connections();
		const needle = String(handle ?? '').trim().toLowerCase();
		if (!needle) {
			return { error: 'Provide a "connection" (a connection label or id from list_connections).' };
		}
		const ref = all.find((c) => c.id.toLowerCase() === needle || c.label.toLowerCase() === needle);
		if (!ref) {
			const known = all.filter((c) => c.allowed).map((c) => c.label).join(', ') || '(none exposed)';
			return { error: `No connection matching "${String(handle)}". Connections available to agents: ${known}.` };
		}
		if (!ref.allowed) {
			return { error: `Connection "${ref.label}" is not exposed to agents. Enable it in SnoutData Studio → Settings → Agent access.` };
		}
		return { ref };
	}

	/** Run a tool and record it. This is the MCP counterpart of the engine's `runTool` audit call:
	 *  one point that every agent tool passes through, so a tool added later is logged without
	 *  anyone remembering to log it. */
	async call(name: string, args: Record<string, unknown>, caller: AgentCaller): Promise<ToolOutput> {
		const startedAt = this.now();
		const callId = `${caller.transport}-${++this.callSeq}`;
		let output: ToolOutput;
		try {
			output = await this.runTool(name, args, caller);
		} catch (err) {
			output = { text: `Tool error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
		}
		// One measurement, two records: the timeline and the audit trail must agree about how long
		// the call took, and reading the clock twice makes them disagree by a tick.
		const durationMs = this.now() - startedAt;
		// EVERY call is recorded, database or app, successful or refused: this log is the user's
		// answer to "what has the agent been doing", and a timeline with the refusals missing would
		// be the least honest version of it.
		try {
			this.recordActivity(name, args, output, durationMs, caller);
		} catch {
			// An unwritable log must never fail the agent's call.
		}
		if (this.deps.audit) {
			// Best-effort: an unwritable audit log must never fail the agent's call.
			try {
				this.deps.audit({
					callId,
					tool: name,
					origin: caller.transport,
					mutates: isMutating(name, args) || this.capabilityByName(name, caller)?.mutates === true,
					arguments: args,
					ok: !output.isError,
					summary: summarise(name, args, output),
					error: output.isError ? output.text : undefined,
					durationMs,
					connectionId: output.connectionId,
				}, caller.clientName);
			} catch {
				// swallow
			}
		}
		return output;
	}

	/**
	 * The published capabilities, as MCP tools. Named exactly as the capability is (the registry
	 * already refuses a name that collides with a built-in database tool), so an agent calls
	 * `open_query_tab` the same way the assistant does and there is one vocabulary, not two.
	 */
	/** The app half of the tool list: what the agent can do to the app, plus the tool that says
	 *  where each one stands. Empty in a build with no capability bridge. */
	private appActionTools(caller: AgentCaller): ToolDef[] {
		if (!this.deps.invokeCapability) {
			return [];
		}
		return [APP_ACTIONS_TOOL, ...this.capabilityTools(caller)];
	}

	private capabilityTools(caller: AgentCaller): ToolDef[] {
		const specs = caller.catalogue;
		// A capability the assistant has under a name this server already serves (list_connections)
		// is left out: the built-in answers that name in `callTool` anyway, and a tool list with the
		// same name twice is one a client may refuse whole.
		const builtIn = new Set(TOOLS.map((tool) => tool.name));
		return specs.filter((spec) => !builtIn.has(spec.name)).map((spec) => ({
			name: spec.name,
			// Say which ones change things, and say it in a sentence that stays true. The tool list
			// is frozen at connect (the MCP adapter snapshots it) and clients call tools/list once, so
			// baking the CURRENT permission in here ships a fact with a shelf life: the user flips
			// the switch in Settings and the agent goes on believing whatever it was told at
			// connect. The live answer is list_app_actions, which is one call away at any moment.
			description: spec.mutates
				? `${spec.description} (Changes the app, so it needs the user's permission. Call it when the task calls for it: the app asks them, and they can allow it once or for good. list_app_actions says what is already allowed.)`
				: spec.description,
			inputSchema: (spec.parameters as Record<string, unknown>) ?? { type: 'object', properties: {} },
			annotations: spec.mutates
				? { readOnlyHint: false, destructiveHint: /^(delete|remove|reset|rotate)_/.test(spec.name) }
				: READ_ONLY,
		}));
	}

	/**
	 * Every app action and where it currently stands, as the agent's live view of its own
	 * permissions. This exists because the tool list is frozen at connect: it is the one place an
	 * agent can learn that the user has since said yes (or taken it back), and the one place the
	 * whole surface is listed whether or not it is allowed.
	 *
	 * Listing the refused ones matters more than it looks. An agent told only what it may do reads
	 * that as what the app CAN do, and then tells the user the app has no monitors rather than
	 * that it needs a yes to build one. The user never learns the feature exists, because nobody
	 * opens a settings page to browse a list of things they have not heard of.
	 */
	private listAppActions(caller: AgentCaller): ToolOutput {
		const specs = caller.catalogue;
		if (specs.length === 0) {
			return { text: 'This build exposes no app actions.' };
		}
		const changesAllowed = this.deps.allowMutatingCapabilities?.() === true;
		const standing = new Set(this.deps.autoApprovedCapabilities?.() ?? []);
		const lines = specs.map((spec) => {
			if (!spec.mutates) {
				return `- ${spec.name}: allowed (reads only, never asks)`;
			}
			if (!changesAllowed) {
				return `- ${spec.name}: needs permission (app changes are off; calling it asks the user to turn them on)`;
			}
			return standing.has(spec.name)
				? `- ${spec.name}: allowed (the user allowed this one for good; it runs without asking)`
				: `- ${spec.name}: needs permission (calling it asks the user, once)`;
		});
		const header = changesAllowed
			? 'App changes by agents are ON. Actions that change something still ask the user unless they allowed that one for good.'
			: 'App changes by agents are currently OFF. Every action below still WORKS: calling one asks the user to turn app changes on and allow it. Ask when the task calls for it; do not tell the user the app cannot do these things.';
		return { text: `${header}\n\n${lines.join('\n')}` };
	}

	/** What the AI may see of one database (or, with no id, the default). */
	private levelFor(connectionId: string | undefined): DataAccessLevel {
		return effectiveDataAccess(this.deps.dataAccess?.(connectionId));
	}

	private capabilityByName(name: string, caller: AgentCaller): CapabilitySpec | undefined {
		return caller.catalogue.find((spec) => spec.name === name);
	}

	/**
	 * Run one app capability. Its refusals are plain sentences rather than protocol errors, because
	 * the agent's job after a refusal is to tell the user what to switch on.
	 *
	 * A capability is held to the same per-connection allowlist as the database tools, whichever
	 * way it reaches a connection (its spec says, see `implicitConnection` and `returnsData`):
	 *
	 * - one it NAMES must be exposed to agents, and is passed on by id so the app acts on the one
	 *   checked here;
	 * - one it acts on WITHOUT naming (the active tab's, the result grid's, the last error's, the
	 *   connections of the flow or project it names) is asked of the app before anything runs, must
	 *   be exposed too, and is pinned: the app refuses the call if the answer changed meanwhile;
	 * - what it hands back from a database goes out only when every connection it came from is
	 *   exposed, and then only as much as that connection's data-access level allows.
	 *
	 * Without this an agent could run anything on whatever tab is active (insert_sql, then
	 * run_current), or read rows back out of a driver's error with get_last_error.
	 */
	private async runCapability(spec: CapabilitySpec, args: Record<string, unknown>, caller: AgentCaller): Promise<ToolOutput> {
		if (!this.deps.invokeCapability) {
			return { text: 'This build cannot run app actions.', isError: true };
		}
		const scoped = this.scopeCapability(spec, args);
		if (!scoped.ok) {
			return { text: scoped.error, isError: true, refused: true };
		}
		const implicit = await this.implicitConnections(spec, scoped.args, caller);
		if (!implicit.ok) {
			return { text: implicit.error, isError: true, refused: true, connectionId: implicit.connectionId };
		}
		const answered = await this.deps.invokeCapability(spec.name, scoped.args, caller.clientName, implicit.expect);
		const acting = [...(scoped.connectionId ? [scoped.connectionId] : []), ...implicit.ids];
		const connectionId = acting[0] ?? answered.dataConnectionId;
		const withheld = this.withheldContent(spec, answered, acting);
		if (withheld) {
			return { text: withheld, isError: true, refused: true, connectionId };
		}
		// Values are checked on the way OUT, against the level of the connection they came from.
		// Content tied to a connection not exposed to agents, or to none at all (a log line the app
		// could not attribute), is held to schema only: it keeps its error class and drops its text.
		const result = gateValuesResult(spec.name, answered, (id) => (id && this.deps.connections().some((c) => c.id === id && c.allowed) ? this.levelFor(id) : 'schema'));
		if (!result.ok) {
			return { text: result.error ?? `"${spec.name}" did not run.`, isError: true, refused: result.refused === true, connectionId };
		}
		// The summary is the human sentence the capability wrote about itself; `data` is what a
		// read capability actually returned. Both matter to the model, so both go out.
		const data = result.data === undefined ? '' : `
${JSON.stringify(result.data, null, 2)}`;
		return { text: `${result.summary || 'Done.'}${data}`, connectionId };
	}

	/**
	 * The arguments a capability may run with: its connection argument resolved to a connection
	 * exposed to agents and replaced by that connection's id. A required one left out is passed on
	 * (the capability refuses a call without it), as is one the spec says touches no connection when
	 * absent; any other optional one left out would mean the app's selected connection, which this
	 * agent may not be allowed, so it is refused here.
	 */
	private scopeCapability(spec: CapabilitySpec, args: Record<string, unknown>): { ok: true; args: Record<string, unknown>; connectionId?: string } | { ok: false; error: string } {
		const arg = capabilityConnectionArg(spec);
		if (!arg) {
			return { ok: true, args };
		}
		const value = args[arg];
		if (value === undefined || value === null || value === '') {
			const required = (spec.parameters as { required?: unknown }).required;
			if ((Array.isArray(required) && required.includes(arg)) || spec.connectionWhenAbsent === 'none') {
				return { ok: true, args };
			}
			return { ok: false, error: `Name the connection with "${arg}" (a connection label or id from list_connections). Left out, "${spec.name}" would use the one selected in the app, which may not be one the user has exposed to agents.` };
		}
		if (typeof value !== 'string') {
			return { ok: false, error: `"${arg}" must be a connection label or id from list_connections.` };
		}
		const resolved = this.resolve(value);
		if (resolved.error || !resolved.ref) {
			return { ok: false, error: resolved.error ?? 'Unknown connection.' };
		}
		return { ok: true, args: { ...args, [arg]: resolved.ref.id }, connectionId: resolved.ref.id };
	}

	/**
	 * The connections a capability acts on without the call naming them, asked of the app before it
	 * runs, each of which must be exposed to agents. `expect` pins them for the run.
	 */
	private async implicitConnections(spec: CapabilitySpec, args: Record<string, unknown>, caller: AgentCaller): Promise<{ ok: true; ids: string[]; expect?: string[] } | { ok: false; error: string; connectionId?: string }> {
		switch (spec.implicitConnection) {
			case 'none':
			case 'perItem':
				// perItem: each entry carries its own connection, judged on the way out.
				return { ok: true, ids: [] };
			case 'activeTab':
			case 'result':
			case 'lastError':
			case 'target':
				break;
			default: {
				// A kind added to the spec without a rule here is refused, never let through.
				const unknown: never = spec.implicitConnection;
				return { ok: false, error: `"${spec.name}" acts on a connection in a way this build cannot check (${String(unknown)}), so it is not run.` };
			}
		}
		const answer = this.deps.resolveCapabilityConnections
			? await this.deps.resolveCapabilityConnections(spec.name, args, caller.clientName)
			: undefined;
		if (!answer || !answer.ok || !Array.isArray(answer.connectionIds)) {
			return { ok: false, error: `The app cannot say which connection "${spec.name}" would act on (${IMPLICIT_WHERE[spec.implicitConnection]}), so it is not run. ${answer?.error ?? ''}`.trim() };
		}
		for (const id of answer.connectionIds) {
			const ref = this.deps.connections().find((c) => c.id === id);
			if (!ref) {
				return { ok: false, error: `"${spec.name}" would act on a connection the app could not name (${IMPLICIT_WHERE[spec.implicitConnection]}), so it is not run.` };
			}
			if (!ref.allowed) {
				return {
					ok: false,
					connectionId: ref.id,
					error: spec.implicitConnection === 'lastError'
						? `The last error came from "${ref.label}", which is not exposed to agents, so it is not handed on. The user can enable it in SnoutData Studio → Settings → Agent access.`
						: `"${spec.name}" would act on "${ref.label}" (${IMPLICIT_WHERE[spec.implicitConnection]}), which is not exposed to agents. The user can enable it in SnoutData Studio → Settings → Agent access.`,
				};
			}
		}
		return { ok: true, ids: answer.connectionIds, expect: answer.connectionIds };
	}

	/**
	 * Why a capability's answer may not be handed on, or undefined. Anything it returns from a
	 * database (`returnsData`), its errors included, goes out only when every connection it came
	 * from is exposed to agents. Content the app could not tie to a connection goes out only when
	 * the engine knows how to reduce it to a value-free form (the last error, the log), which the
	 * data-access gate then does; otherwise it is withheld. The sentence is fixed: nothing of the
	 * withheld content is in it.
	 */
	private withheldContent(spec: CapabilitySpec, result: CapabilityResult, acting: string[]): string | undefined {
		if (spec.returnsData === 'none') {
			return undefined;
		}
		const exposed = (id: string): McpConnectionRef | string => {
			const ref = this.deps.connections().find((c) => c.id === id);
			if (!ref) {
				return `"${spec.name}" carries content from a database the app could not name, so it is not handed on.`;
			}
			return ref.allowed ? ref : `"${spec.name}" would hand on content from "${ref.label}", which is not exposed to agents. The user can enable it in SnoutData Studio → Settings → Agent access.`;
		};
		const sources = [...new Set([...acting, ...(result.dataConnectionId ? [result.dataConnectionId] : [])])];
		for (const id of sources) {
			const ref = exposed(id);
			if (typeof ref === 'string') {
				return ref;
			}
		}
		const carries = result.ok || result.errorFromDatabase === true;
		const reducible = valuesReducedBelowNeed(spec.name);
		const unattributed = `"${spec.name}" carries content from a database and the app could not say which, so it is not handed on.`;
		if (spec.implicitConnection === 'perItem') {
			// Each entry names its own connection. An entry from one not exposed, or from none, is
			// reduced by the gate where the engine knows how; anywhere else the whole answer is held.
			const entries = Array.isArray(result.data) ? result.data as { connectionId?: unknown }[] : undefined;
			if (carries && !entries) {
				return unattributed;
			}
			const unclear = (entries ?? []).some((entry) => typeof entry?.connectionId !== 'string' || typeof exposed(entry.connectionId) === 'string');
			return unclear && !reducible ? unattributed : undefined;
		}
		if (sources.length === 0 && carries && !reducible && ['none', 'result', 'lastError'].includes(spec.implicitConnection)) {
			return unattributed;
		}
		return undefined;
	}

	private async runTool(name: string, args: Record<string, unknown>, caller: AgentCaller): Promise<ToolOutput> {
		if (name === 'list_connections') {
			const exposed = this.deps.connections().filter((c) => c.allowed);
			if (exposed.length === 0) {
				return { text: 'No connections are currently exposed to agents. The user can enable one in SnoutData → Settings → Agent access.' };
			}
			const lines = exposed.map((c) => {
				const tags = [c.engine ?? c.driver, c.environment, c.readOnly ? 'read-only' : undefined, c.writes && !c.readOnly ? 'writes allowed' : undefined].filter(Boolean).join(', ');
				// What stops a write on a read there: the statement check always, and per engine what
				// the database itself refuses, so an agent is told no more than is true.
				return c.writes && !c.readOnly ? `- ${c.label} (${tags})` : `- ${c.label} (${tags})\n  Reads: ${c.readOnlyBy}`;
			});
			return { text: `${exposed.length} connection(s) available:\n${lines.join('\n')}` };
		}

		if (name === 'list_app_actions') {
			return this.listAppActions(caller);
		}


		// An app capability, if the renderer published one under this name. Checked BEFORE the
		// connection is resolved: a capability is about the app, not a database, and most take no
		// connection at all.
		const capability = this.capabilityByName(name, caller);
		if (capability) {
			return this.runCapability(capability, args, caller);
		}

		const resolved = this.resolve(args.connection);
		if (resolved.error || !resolved.ref) {
			return { text: resolved.error ?? 'Unknown connection.', isError: true };
		}
		const ref = resolved.ref;
		// What the AI may see of THIS database, checked before anything connects or runs.
		const refusal = dataAccessRefusal(name, this.levelFor(ref.id));
		if (refusal) {
			return { text: refusal, isError: true, refused: true, connectionId: ref.id };
		}
		// Tag every outcome with the connection it resolved to, so the audit record says which
		// database the agent touched without each branch having to remember to say so.
		return { ...(await this.dispatchConnectionTool(name, args, ref, caller)), connectionId: ref.id };
	}

	private async dispatchConnectionTool(name: string, args: Record<string, unknown>, ref: McpConnectionRef, caller: AgentCaller): Promise<ToolOutput> {
		switch (name) {
			case 'list_tables':
			case 'describe_table':
			case 'search_columns': {
				if (this.staleSchemas.delete(ref.id)) {
					await this.refreshSchema(ref.id);
				}
				const schema = await this.deps.resolveSchema(ref.id);
				if (!schema) {
					return { text: `Could not read the schema for "${ref.label}" (it may have failed to connect).`, isError: true };
				}
				const output = this.schemaTool(name, args, schema);
				// A table the cache does not have may have been made since, outside this agent too (the
				// user's editor, a migration): read the schema once more before saying it is not there,
				// unless it was read in the last SCHEMA_REREAD_MS.
				const missing = name === 'describe_table' && output.isError && String(args.table ?? '').trim() !== '';
				const readAt = this.schemaReadAt.get(ref.id);
				if (missing && this.deps.refreshSchema && (readAt === undefined || this.now() - readAt >= SCHEMA_REREAD_MS)) {
					await this.refreshSchema(ref.id);
					const fresh = await this.deps.resolveSchema(ref.id);
					return fresh ? this.schemaTool(name, args, fresh) : output;
				}
				return output;
			}
			case 'run_query':
				return this.runQuery(ref, args);
			case 'explain':
				return this.explain(ref, args);
			default:
				return { text: `Unknown tool "${name}". Available tools: ${this.toolList(caller).map((t) => t.name).join(', ')}.`, isError: true };
		}
	}

	/** Read the schema again; a failure (gone offline) leaves the cached one, as the assistant does. */
	private async refreshSchema(id: string): Promise<void> {
		this.schemaReadAt.set(id, this.now());
		try {
			await this.deps.refreshSchema?.(id);
		} catch {
			// The schema tools still answer, from the cache.
		}
	}

	private schemaTool(name: string, args: Record<string, unknown>, schema: DatabaseSchema): ToolOutput {
		const tables = schema.tables;
		if (name === 'list_tables') {
			const filter = String(args.filter ?? '').toLowerCase();
			const matched = filter ? tables.filter((t) => t.name.toLowerCase().includes(filter)) : tables;
			if (matched.length === 0) {
				return { text: filter ? `No tables match "${String(args.filter)}".` : 'The database has no tables.' };
			}
			const lines = matched.slice(0, MAX_TABLE_LINES).map((t) => `${qualified(t)} (${t.kind}, ${t.columns.length} cols)`);
			const more = matched.length > MAX_TABLE_LINES ? `\n…and ${matched.length - MAX_TABLE_LINES} more — narrow with a filter.` : '';
			return { text: `${matched.length} tables:\n${lines.join('\n')}${more}` };
		}
		if (name === 'describe_table') {
			const wanted = String(args.table ?? '').toLowerCase();
			if (!wanted) {
				return { text: 'Provide a table name.', isError: true };
			}
			const table = tables.find((t) => t.name.toLowerCase() === wanted || qualified(t).toLowerCase() === wanted);
			if (!table) {
				const near = tables.filter((t) => t.name.toLowerCase().includes(wanted)).slice(0, 10).map((t) => t.name);
				return { text: `No table named "${String(args.table)}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ' Use list_tables to see what exists.'}`, isError: true };
			}
			return { text: describeTable(table, schema.routines ?? []) };
		}
		// search_columns
		const term = String(args.term ?? '').toLowerCase();
		if (!term) {
			return { text: 'Provide a search term.', isError: true };
		}
		const hits: string[] = [];
		for (const table of tables) {
			if (table.name.toLowerCase().includes(term)) {
				hits.push(`${qualified(table)} (table)`);
			}
			for (const column of table.columns) {
				if (column.name.toLowerCase().includes(term)) {
					hits.push(`${qualified(table)}.${column.name} (${column.dataType})`);
				}
			}
			if (hits.length >= MAX_COLUMN_HITS) {
				break;
			}
		}
		return { text: hits.length ? `${hits.length} matches for "${String(args.term)}":\n${hits.join('\n')}` : `No tables or columns match "${String(args.term)}".` };
	}

	private async runQuery(ref: McpConnectionRef, args: Record<string, unknown>): Promise<ToolOutput> {
		const sql = String(args.sql ?? '').trim();
		if (!sql) {
			return { text: 'Provide a SQL statement.', isError: true };
		}
		// Read-only by default. A connection only escapes the guard when the user has explicitly
		// granted writes for it (ref.writes); even then the connection's own read-only flag, enforced
		// downstream in execute(), still has the final say.
		if (!ref.writes) {
			const refusal = readOnlyError(sql, ref.driver, ref.flavor);
			if (refusal) {
				return { text: refusal, isError: true, refused: true, sql };
			}
		}
		const maxRows = clampRows(args.maxRows);
		// A read (no write grant) also asks the DATABASE to refuse writes, where the engine can: the
		// check above is lexical and cannot see that `SELECT cleanup()` calls a function that writes.
		const outcome = await this.deps.execute(ref.id, autoLimit(sql, maxRows), { readOnly: !ref.writes });
		if (!outcome.ok) {
			return { text: `Query error: ${outcome.error}`, isError: true, sql };
		}
		// With writes allowed the database is not asked to refuse them, so any statement may have
		// changed the schema (`SELECT f()` where f makes a table passes the statement check): the
		// next schema tool reads it again. Only then, so a run of statements costs one read.
		if (ref.writes) {
			this.staleSchemas.add(ref.id);
		}
		const { fields, rows, rowCount, durationMs } = outcome.result;
		return { text: formatRows(fields.map((f) => f.name), rows, rowCount, durationMs, maxRows), sql, rowCount };
	}

	/** Write one line of the agent's activity timeline. Best-effort; never blocks the response. */
	private recordActivity(name: string, args: Record<string, unknown>, output: ToolOutput, durationMs: number, caller: AgentCaller): void {
		const ref = output.connectionId ? this.deps.connections().find((c) => c.id === output.connectionId) : undefined;
		this.deps.log({
			tool: name,
			client: caller.clientName,
			kind: this.capabilityByName(name, caller) ? 'app' : 'query',
			// The tool's own first line. NOT summarise(), which prefixes the tool name for the audit
			// log; the timeline already shows the tool as a chip, so that would read twice.
			summary: output.text.split('\n', 1)[0].trim(),
			mutates: isMutating(name, args) || this.capabilityByName(name, caller)?.mutates === true,
			connectionId: ref?.id,
			connectionLabel: ref?.label,
			environment: ref?.environment,
			sql: output.sql,
			outcome: output.isError
				? { ok: false, error: output.text, refused: output.refused }
				: { ok: true, rowCount: output.rowCount, durationMs },
		});
	}

	private async explain(ref: McpConnectionRef, args: Record<string, unknown>): Promise<ToolOutput> {
		const sql = String(args.sql ?? '').trim().replace(/;\s*$/, '');
		if (!sql) {
			return { text: 'Provide a SQL statement to explain.', isError: true };
		}
		// The inner statement must itself be read-only.
		const refusal = readOnlyError(sql, ref.driver, ref.flavor);
		if (refusal) {
			return { text: refusal, isError: true };
		}
		const explained = `EXPLAIN ${sql}`;
		const outcome = await this.deps.execute(ref.id, explained, { readOnly: true });
		if (!outcome.ok) {
			return { text: `Explain error: ${outcome.error}`, isError: true, sql: explained };
		}
		const { fields, rows, rowCount, durationMs } = outcome.result;
		return { text: formatRows(fields.map((f) => f.name), rows, rowCount, durationMs, DEFAULT_MAX_ROWS), sql: explained, rowCount };
	}
}

/**
 * Did this call intend to change something? Only `run_query` can: every other agent tool reads.
 * Judged from the SQL rather than the outcome, exactly as the chat path judges it — "mutates" is
 * about what was attempted, so a write that errored at the database still reads as a write. A
 * statement that isn't read-only only reaches the driver on a connection the user granted writes
 * to, so this is also the flag that says "the write grant was used".
 */
function isMutating(name: string, args: Record<string, unknown>): boolean {
	return name === 'run_query' && typeof args.sql === 'string' && readOnlyError(args.sql) !== undefined;
}

/** One line describing the outcome, for the audit record. The tool's own first line of output is
 *  the most informative thing available ("3 tables:", "Refused: …"), so use it rather than
 *  re-deriving a description the tool already wrote. */
function summarise(name: string, args: Record<string, unknown>, output: ToolOutput): string {
	const first = output.text.split('\n', 1)[0].trim();
	const target = typeof args.connection === 'string' && args.connection ? ` on ${args.connection}` : '';
	return `${name}${target}: ${first.length > 200 ? `${first.slice(0, 200)}…` : first}`;
}

/** A tool's arguments, one line each: name, type, required or not, and what it is. */
function argumentLines(schema: Record<string, unknown>): string[] {
	const properties = (schema.properties ?? {}) as Record<string, { type?: unknown; description?: unknown }>;
	const required = new Set(Array.isArray(schema.required) ? schema.required as string[] : []);
	return Object.entries(properties).map(([name, prop]) => {
		const type = typeof prop?.type === 'string' ? prop.type : 'any';
		const description = typeof prop?.description === 'string' ? `: ${prop.description}` : '';
		return `  ${name} (${type}${required.has(name) ? ', required' : ''})${description}`;
	});
}

function clampRows(value: unknown): number {
	const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_MAX_ROWS;
	return Math.max(1, Math.min(MAX_MAX_ROWS, n));
}
