/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, createServer as createNetServer, type AddressInfo } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { agentHouseRules, ONE_TOOL_NAME } from '../shared/agentHouseRules';

import { AgentToolCore, type AgentCaller, type AgentToolDeps, type ToolDef } from './agentTools';
import { handleAgentApi, isAgentApiRoute, readJson, sendJson } from './agentApi';
import {
	MCP_SERVER_NAME,
	type CliTokenErrorCode,
	type CliTokenRequestBody,
	type CliTokenResponse,
	type CliWhoamiResponse,
	type McpLockout,
} from '../shared/mcp';
import type { CapabilitySpec } from '../shared/capabilities';

// The tool core moved to agentTools.ts; these stay importable from here.
export { toConnectionRefs, type AgentToolDeps, type McpConnectionRef } from './agentTools';

// A local MCP server (Streamable-HTTP transport, JSON responses) that exposes the app's
// connection broker to an external agent — Claude Code, or any MCP client. The agent gets a
// *capability* (run this read-only query against the connection named "prod-ro"), never a
// secret: credentials stay in the keychain and are resolved in main, exactly as for the app's
// own UI. This module is deliberately electron-free (node:http + node:crypto only) so it unit-tests
// under `node --test`; everything app-specific is injected via McpServerDeps.

const HOST = '127.0.0.1';

/** MCP protocol revision we implement; echoed back on initialize if the client doesn't pin one. */
const PROTOCOL_VERSION = '2025-06-18';
/** Path the JSON-RPC endpoint lives at. */
const ENDPOINT = '/mcp';
/**
 * The sign-in handoff: who is signed in, and a token of your own.
 *
 * Plain HTTP routes rather than MCP tools, deliberately. The tool list is FROZEN at connect,
 * so anything registered there has to be static and unconditional; and this is about the ACCOUNT,
 * not about a database, so it has to answer whether or not a single connection is on the allowlist.
 * Both point the same way: two routes beside `/mcp`, on the server that already exists, reached by
 * the port and token the caller already reads out of `userData/mcp.json`.
 */
const WHOAMI_ENDPOINT = '/cli/whoami';
const TOKEN_ENDPOINT = '/cli/token';
/**
 * `GET /cli/prove?nonce=<nonce>`: this app proves it holds the bearer token WITHOUT being sent it.
 *
 * The token lives in `userData/mcp.json` and the port is predictable, and a loopback port is not
 * per-user: another account can hold it while the app is closed. So a client that read the token
 * from that file must not send it to whatever answers there. It sends a fresh random nonce here
 * first, unauthenticated, and sends the bearer only if the answer is {@link studioProof} of that
 * nonce for the port it dialled. Only a holder of the token can compute it, the nonce makes an old
 * answer worthless, and the port in the proof stops one listener relaying another's.
 */
const PROVE_ENDPOINT = '/cli/prove';
/** What a client nonce may look like: base64url, 128 bits at least. */
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
/** The proof's domain, so an HMAC of this token for another purpose can never pass as one. */
export const STUDIO_PROOF_CONTEXT = 'snoutdata-studio-proof-v1';
/**
 * Wrong bearers (a token that was never issued here) tolerated from one remote address inside
 * {@link BAD_BEARER_WINDOW_MS} before that address is throttled for {@link LOCKOUT_MS}: a request
 * from it whose bearer is WRONG is refused with 429 until the cool-down ends. A bearer that was
 * issued and later replaced is a stale config, not a guess, and does not count.
 *
 * Only failing requests are throttled. Every local client, the person's own agents included, comes
 * from 127.0.0.1, so refusing the ADDRESS would let any program keep those agents out for as long as
 * it kept guessing (five wrong bearers every five minutes would do it). A request with the right
 * token is always served, and the proof endpoint always answers, whatever else that address sent.
 * A guess costs the guesser a 429 and gets no answer either way; the token is 256 bits, so the
 * throttle is a signal to the person rather than the thing that stops a guess.
 *
 * The token is NEVER rotated here. Rotating on wrong bearers let any local process break every
 * config the person had pasted, at will. The app is told (`onLockout`) and offers a rotation, which
 * only the person can start.
 */
export const BAD_BEARER_LIMIT = 5;
export const BAD_BEARER_WINDOW_MS = 10 * 60_000;
export const LOCKOUT_MS = 5 * 60_000;
/**
 * MCP sessions kept at once, and how long one may sit unused. A client that sends an id past either
 * is answered 404, the transport's way of saying "initialize again", which restores its name; so
 * neither bound can leave an agent unnamed for the rest of its run.
 */
export const MAX_MCP_SESSIONS = 64;
export const MCP_SESSION_IDLE_MS = 24 * 60 * 60_000;
/** The Streamable-HTTP session header (lower-case, as node gives request headers). */
const SESSION_HEADER = 'mcp-session-id';

/** One MCP client's session: who it said it is, and the capability list it was shown. */
interface McpSession {
	clientName: string;
	snapshot: CapabilitySpec[];
	lastUsed: number;
}

/**
 * The one tool of the one-tool form (`/mcp?tools=one`): every tool behind a single definition, so a
 * session pays for one tool however many there are, and asks for the rest when it needs them.
 * Our approval card is the only per-tool gate in this form, since the
 * client sees one tool and its "always allow" covers all of them.
 */
const ONE_TOOL: ToolDef = {
	name: ONE_TOOL_NAME,
	description: 'SnoutData Studio: the databases the user exposed to agents, and the app itself. {"tool": "manual"} lists the domains; {"tool": "manual", "arguments": {"domain": "<domain>"}} lists that domain\'s tools with their arguments; {"tool": "<name>", "arguments": {...}} calls one. Anything that changes the app asks the user first.',
	inputSchema: {
		type: 'object',
		properties: {
			tool: { type: 'string', description: '"manual", or the name of a tool from the manual.' },
			arguments: { type: 'object', description: 'The tool\'s arguments; for "manual", an optional {"domain": "<domain>"}.' },
		},
		required: ['tool'],
	},
};

/** How the one-tool form asks for a domain, as its manual says it. */
const ONE_TOOL_ASK = '{"tool": "manual", "arguments": {"domain": "<domain>"}}';

/** What one POST to /mcp carries in and out about its session. */
interface McpRequestContext {
	/** The request came to `/mcp?tools=one`. */
	oneTool?: boolean;
	/** The session the request named, when it named a live one. */
	session?: McpSession;
	/** The id an `initialize` in this request issued, sent back as the session header. */
	issued?: string;
}

/** The configured port is held by something else: the broker did not start, and did not move. */
export class McpPortInUseError extends Error {
	constructor(public readonly port: number) {
		super(`Port ${port} on 127.0.0.1 is already in use by another program.`);
		this.name = 'McpPortInUseError';
	}
}

/**
 * Is `port` on 127.0.0.1 free for the broker: nothing answers a connection there, and it can be
 * bound. Both, because a bind test alone passes a port another program holds on a different
 * address, and the broker's clients dial 127.0.0.1.
 */
export async function loopbackPortFree(port: number): Promise<boolean> {
	const answers = await new Promise<boolean>((resolve) => {
		const socket = connect({ host: HOST, port });
		const done = (value: boolean): void => {
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(500, () => done(false));
		socket.once('connect', () => done(true));
		socket.once('error', () => done(false));
	});
	if (answers) {
		return false;
	}
	return new Promise<boolean>((resolve) => {
		const probe = createNetServer();
		probe.once('error', () => resolve(false));
		probe.listen(port, HOST, () => probe.close(() => resolve(true)));
	});
}

/** The first port above `taken` (within a small range) that {@link loopbackPortFree} passes, or null. */
export async function nextFreeLoopbackPort(taken: number, isFree: (port: number) => Promise<boolean> = loopbackPortFree): Promise<number | null> {
	for (let port = taken + 1; port <= Math.min(taken + PORT_SCAN, 65535); port++) {
		if (await isFree(port)) {
			return port;
		}
	}
	return null;
}

/** The proof of holding `token`, for one client nonce, on the port the client dialled. */
export function studioProof(token: string, port: number, nonce: string): string {
	return createHmac('sha256', token).update(`${STUDIO_PROOF_CONTEXT}\n${port}\n${nonce}`).digest('base64url');
}
/** How many ports above a taken one to look at when suggesting another (never walked to by itself). */
const PORT_SCAN = 20;



/** Everything the server needs from the rest of the app, injected so this stays electron-free. */
export interface McpServerDeps extends AgentToolDeps {
	serverInfo: { name: string; version: string };
	/** The current bearer token; compared (timing-safe) against the request's Authorization header. */
	token(): string;
	/**
	 * Was this bearer once the token here, since replaced? A stale config sends one; it is refused
	 * like any wrong bearer but does not count toward a lockout. Absent ⇒ every wrong bearer counts.
	 */
	isRetiredToken?(bearer: string): boolean;
	/**
	 * A remote address sent {@link BAD_BEARER_LIMIT} wrong bearers and is now refused until
	 * `until`. The app tells the person and offers to replace the token; it never does so itself.
	 */
	onLockout?(lockout: McpLockout): void;

	/* --- The sign-in handoff. See WHOAMI_ENDPOINT above. --- */

	/** This computer's name, for the whoami answer and the minted token's name. Absent ⇒ unnamed. */
	machine?(): string;
	/**
	 * The signed-in account's email, or null when nobody is signed in. NEVER the session, and
	 * nothing that could stand in for one. Absent ⇒ this build reports signed out.
	 */
	account?(): string | null;
	/** Whether the user has left the handoff switched on (McpStore.signInHandoff). Absent ⇒ on. */
	signInHandoff?(): boolean;
	/**
	 * Ask the person at this computer, and on a yes mint an `sdt_` token through the control plane.
	 *
	 * The whole of "mint, never lend" lives on the other side of this function: it MINTS, so what
	 * comes back is a fresh credential that appears in `snoutdata tokens list`, is revocable, and
	 * lands on the audit log as itself. Lending the app's session instead would hand over the user's entire
	 * login with no way to see it or take it back, so no shape of this dep returns one.
	 *
	 * Absent ⇒ the mint endpoint answers `not-ready`.
	 */
	mintCliToken?(request: { client: string; command?: string }): Promise<CliTokenResponse>;
}


/** A JSON-RPC error thrown from message handling, carrying a JSON-RPC error code. */
class RpcError extends Error {
	constructor(public readonly code: number, message: string) {
		super(message);
	}
}

export class LocalMcpServer {
	private server: Server | undefined;
	private boundPort = 0;
	/**
	 * The capability list as this client was told it. Snapshotted at `initialize` and then held
	 * still, because the transport is Streamable-HTTP with JSON responses and no SSE stream: there
	 * is no way to deliver `notifications/tools/list_changed`, so a tool list that changed under a
	 * client mid-session would just be a list it can never learn about. A capability registered
	 * later is picked up on the next connect.
	 */
	private capabilitySnapshot: CapabilitySpec[] | null = null;
	/** The agent's self-reported name from `initialize`, recorded on each audit entry so the log
	 *  says WHICH agent acted. Clients are not required to send one, hence the fallback. */
	private clientName = 'unknown agent';
	/**
	 * The sessions `initialize` issued, by `Mcp-Session-Id`, oldest use first. A client that echoes
	 * its id is resolved against its own name and snapshot, so two agents connected at once never
	 * share either. The two fields above are what a client that sends NO id gets: the last
	 * `initialize`, as before sessions existed.
	 */
	private sessions = new Map<string, McpSession>();
	/** Every tool and the rules it runs under. This class is only the MCP door to it. */
	private readonly core: AgentToolCore;

	/** When each recent wrong bearer arrived, per remote address, inside the window. */
	private badBearers = new Map<string, number[]>();
	/** Remote addresses whose WRONG bearers are refused until the time each maps to. */
	private lockedOut = new Map<string, McpLockout>();

	constructor(private readonly deps: McpServerDeps) {
		this.core = new AgentToolCore(deps);
	}

	/** This client, as the core sees it: its name, and the capability list it was shown. */
	private caller(ctx: McpRequestContext): AgentCaller {
		if (ctx.oneTool) {
			// One tool never changes, so it never needs list_changed: its manual and its calls read the
			// capabilities fresh, and both always agree (review F10).
			return { transport: 'mcp', clientName: ctx.session?.clientName ?? this.clientName, catalogue: this.deps.capabilities?.() ?? [] };
		}
		if (ctx.session) {
			return { transport: 'mcp', clientName: ctx.session.clientName, catalogue: ctx.session.snapshot };
		}
		return { transport: 'mcp', clientName: this.clientName, catalogue: this.capabilitySnapshot ?? this.deps.capabilities?.() ?? [] };
	}

	/** A call of the one-tool form: the manual, or any tool by name, with its own arguments. */
	private async callOne(name: string, args: Record<string, unknown>, ctx: McpRequestContext): Promise<{ text: string; isError?: boolean }> {
		if (name !== ONE_TOOL_NAME) {
			return { text: `This server has one tool, ${ONE_TOOL_NAME}. Call it with {"tool": "manual"}.`, isError: true };
		}
		const tool = typeof args.tool === 'string' ? args.tool.trim() : '';
		const inner = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments) ? args.arguments as Record<string, unknown> : {};
		if (!tool) {
			return { text: 'Name a tool with "tool": "manual" lists the domains.', isError: true };
		}
		const caller = this.caller(ctx);
		if (tool === 'manual') {
			return this.core.manual(caller, typeof inner.domain === 'string' && inner.domain ? inner.domain : undefined, ONE_TOOL_ASK);
		}
		if (!this.core.templateLine(caller, tool)) {
			// Never the whole list here: the manual is how the list is asked for.
			return { text: `No tool "${tool}". {"tool": "manual"} lists the domains, and a domain's manual its tools.`, isError: true };
		}
		return this.core.call(tool, inner, caller);
	}

	/** The live session under `id`, touched; undefined when unknown or idle too long (then forgotten). */
	private sessionFor(id: string): McpSession | undefined {
		const session = this.sessions.get(id);
		if (!session) {
			return undefined;
		}
		const now = this.now();
		this.sessions.delete(id);
		if (now - session.lastUsed > MCP_SESSION_IDLE_MS) {
			return undefined;
		}
		session.lastUsed = now;
		// Re-inserted so the map stays in order of last use, and the cap drops the stalest.
		this.sessions.set(id, session);
		return session;
	}

	private openSession(clientName: string, snapshot: CapabilitySpec[]): string {
		const id = randomBytes(18).toString('base64url');
		this.sessions.set(id, { clientName, snapshot, lastUsed: this.now() });
		while (this.sessions.size > MAX_MCP_SESSIONS) {
			const oldest = this.sessions.keys().next().value as string;
			this.sessions.delete(oldest);
		}
		return id;
	}

	private now(): number {
		return this.deps.clock ? this.deps.clock() : Date.now();
	}

	running(): boolean {
		return this.server !== undefined;
	}

	port(): number {
		return this.boundPort;
	}

	/**
	 * Bind on 127.0.0.1 at exactly `port` (0: one the OS picks, for tests). Returns the bound port.
	 *
	 * Never walks to another port. The clients the person configured keep dialling this one with
	 * the token, so moving silently would leave them sending it to whatever took the port (which
	 * may have taken it for exactly that reason). A taken port throws {@link McpPortInUseError} and
	 * the app asks the person instead.
	 */
	async start(port: number): Promise<number> {
		if (this.server) {
			return this.boundPort;
		}
		try {
			return await this.listen(port);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' || (err as NodeJS.ErrnoException).code === 'EACCES') {
				throw new McpPortInUseError(port);
			}
			throw err;
		}
	}

	/** The remote addresses whose wrong bearers are refused right now, and until when. */
	lockouts(): McpLockout[] {
		const now = this.now();
		return [...this.lockedOut.values()].filter((l) => l.until > now);
	}

	/** Lift every lockout (the person replaced the token, so a guess at the old one is moot). */
	clearLockouts(): void {
		this.lockedOut.clear();
		this.badBearers.clear();
	}

	async stop(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		if (server) {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	private listen(port: number): Promise<number> {
		return new Promise((resolve, reject) => {
			const server = createServer((req, res) => {
				void this.handle(req, res).catch((err) => {
					sendJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } });
				});
			});
			server.once('error', reject);
			server.listen(port, HOST, () => {
				server.removeListener('error', reject);
				this.server = server;
				// Read the actually-bound port from the socket (covers port 0 = OS-chosen).
				this.boundPort = (server.address() as AddressInfo).port;
				resolve(this.boundPort);
			});
		});
	}

	/** Validate auth + route, then dispatch JSON-RPC. Public so tests can drive it directly. */
	async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		// DNS-rebinding guard, two halves (the bearer token is the real gate, this is defense in
		// depth). A rebound page reaches 127.0.0.1 under ITS OWN host name, so the Host header must
		// name this listener; and a browser sends an Origin where a CLI MCP client does not, so any
		// non-local Origin is refused outright.
		const remote = req.socket.remoteAddress ?? 'unknown';
		if (!mcpHostAllowed(req.headers.host, this.boundPort)) {
			sendJson(res, 403, { error: 'Forbidden host.' });
			return;
		}
		const origin = req.headers.origin;
		if (origin && !isLocalOrigin(origin)) {
			sendJson(res, 403, { error: 'Forbidden origin.' });
			return;
		}
		const [url, query = ''] = (req.url ?? '').split('?', 2);
		// The one route before auth: it is how a client checks this is the app BEFORE it sends the
		// token, so it cannot ask for the token, and it answers nothing but the proof.
		if (url === PROVE_ENDPOINT) {
			this.handleProve(req, res, query);
			return;
		}
		// Auth before routing, so an unauthenticated caller cannot even map what lives here. The right
		// token is served whatever else its address has sent; only a failing request is throttled.
		if (!this.authorized(req)) {
			const left = this.throttledFor(remote);
			if (left > 0) {
				res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(Math.ceil(left / 1000)) });
				res.end(JSON.stringify({ error: 'Too many requests with a wrong token: wrong tokens are refused for a while.' }));
				return;
			}
			this.noteBadBearer(req, remote);
			res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
			res.end(JSON.stringify({ error: 'Unauthorized: a valid Bearer token is required.' }));
			return;
		}
		if (url === WHOAMI_ENDPOINT) {
			await this.handleWhoami(req, res);
			return;
		}
		if (url === TOKEN_ENDPOINT) {
			await this.handleMint(req, res);
			return;
		}
		// The UTCP/HTTP door: the same core, after the same guards and the same bearer.
		if (isAgentApiRoute(url)) {
			await handleAgentApi(req, res, url, query, { core: this.core, capabilities: () => this.deps.capabilities?.() ?? [], version: this.deps.serverInfo.version });
			return;
		}
		if (url !== ENDPOINT) {
			sendJson(res, 404, { error: `No route ${req.method} ${url}` });
			return;
		}
		// We never push server-initiated messages, so there's no SSE stream to GET.
		if (req.method === 'GET') {
			res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
			res.end(JSON.stringify({ error: 'Method not allowed; POST JSON-RPC to this endpoint.' }));
			return;
		}
		const header = req.headers[SESSION_HEADER];
		const sessionId = typeof header === 'string' && header ? header : undefined;
		// The transport's way to end a session: forget it.
		if (req.method === 'DELETE' && sessionId) {
			this.sessions.delete(sessionId);
			res.writeHead(204);
			res.end();
			return;
		}
		if (req.method !== 'POST') {
			res.writeHead(405, { allow: 'POST' });
			res.end();
			return;
		}

		let body: unknown;
		try {
			body = await readJson(req);
		} catch {
			sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON body.' } });
			return;
		}

		// A JSON-RPC call may be a single message or a batch. Notifications (no id) yield no response.
		const messages = Array.isArray(body) ? body : [body];
		const ctx: McpRequestContext = { oneTool: new URLSearchParams(query).get('tools') === 'one' };
		const initializing = messages.some((m) => !!m && typeof m === 'object' && (m as { method?: unknown }).method === 'initialize');
		if (sessionId && !initializing) {
			ctx.session = this.sessionFor(sessionId);
			if (!ctx.session) {
				// Studio restarted, or the session was dropped: the client initializes again, and its
				// name comes back with it. Answering as "unknown agent" instead would last its whole run.
				sendJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found: initialize again.' } });
				return;
			}
		}
		const responses: unknown[] = [];
		for (const message of messages) {
			const response = await this.processMessage(message, ctx);
			if (response) {
				responses.push(response);
			}
		}
		if (ctx.issued) {
			res.setHeader('Mcp-Session-Id', ctx.issued);
		}
		if (responses.length === 0) {
			res.writeHead(202);
			res.end();
			return;
		}
		sendJson(res, 200, Array.isArray(body) ? responses : responses[0]);
	}

	private authorized(req: IncomingMessage): boolean {
		const bearer = bearerOf(req);
		return bearer !== null ? safeEqual(bearer, this.deps.token()) : false;
	}

	/** How long, in ms, wrong bearers from `remote` are still refused outright (0: not throttled). */
	private throttledFor(remote: string): number {
		const locked = this.lockedOut.get(remote);
		if (!locked) {
			return 0;
		}
		const left = locked.until - this.now();
		if (left <= 0) {
			this.lockedOut.delete(remote);
			return 0;
		}
		return left;
	}

	/** `GET /cli/prove?nonce=…`: see {@link PROVE_ENDPOINT}. */
	private handleProve(req: IncomingMessage, res: ServerResponse, query: string): void {
		if (req.method !== 'GET') {
			res.writeHead(405, { 'content-type': 'application/json', allow: 'GET' });
			res.end(JSON.stringify({ ok: false, error: 'GET this endpoint.' }));
			return;
		}
		const nonce = new URLSearchParams(query).get('nonce') ?? '';
		if (!NONCE.test(nonce)) {
			sendJson(res, 400, { ok: false, error: 'A nonce of 22 to 128 base64url characters is required.' });
			return;
		}
		sendJson(res, 200, { ok: true, proof: studioProof(this.deps.token(), this.boundPort, nonce) });
	}

	/**
	 * Count a wrong bearer from `remote`, and throttle that address's wrong bearers once {@link BAD_BEARER_LIMIT}
	 * arrive inside the window. No header at all is a client that has not been configured, not a
	 * wrong token, and a retired token is a stale config: neither counts.
	 */
	private noteBadBearer(req: IncomingMessage, remote: string): void {
		const bearer = bearerOf(req);
		if (bearer === null) {
			return;
		}
		try {
			if (this.deps.isRetiredToken?.(bearer)) {
				return;
			}
		} catch {
			// Unknown is counted: a lookup that fails must not turn the lockout off.
		}
		const now = this.now();
		const recent = [...(this.badBearers.get(remote) ?? []).filter((at) => now - at < BAD_BEARER_WINDOW_MS), now];
		if (recent.length < BAD_BEARER_LIMIT) {
			this.badBearers.set(remote, recent);
			return;
		}
		this.badBearers.delete(remote);
		const lockout: McpLockout = { remote, until: now + LOCKOUT_MS, attempts: recent.length };
		this.lockedOut.set(remote, lockout);
		try {
			this.deps.onLockout?.(lockout);
		} catch (err) {
			console.error(`[mcp] could not report a lockout: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** The account this computer is signed in as, for the whoami answer and the mint's refusals. */
	private signedInEmail(): string | null {
		try {
			return this.deps.account?.() ?? null;
		} catch {
			return null;
		}
	}

	private handoffOn(): boolean {
		return this.deps.signInHandoff ? this.deps.signInHandoff() === true : true;
	}

	/**
	 * `GET /cli/whoami` — is somebody signed in to this app, and who.
	 *
	 * Answers whether or not any connection is on the MCP allowlist, because it is about the
	 * ACCOUNT and not about a database. Signed out is an ANSWER (`ok: true, signedIn: false`), not
	 * a failure: a caller branching on it should read a field, not an exception.
	 *
	 * It reports the EMAIL and nothing else that identifies the session. There is no shape of this
	 * route that returns a token, and adding one would undo "mint, never lend" by another name.
	 */
	private async handleWhoami(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.writeHead(405, { 'content-type': 'application/json', allow: 'GET' });
			res.end(JSON.stringify({ ok: false, code: 'usage', error: 'GET this endpoint.' }));
			return;
		}
		const email = this.signedInEmail();
		const handoff = this.handoffOn();
		const body: CliWhoamiResponse = {
			ok: true,
			app: { name: this.deps.serverInfo.name, version: this.deps.serverInfo.version },
			machine: this.machineName(),
			signedIn: email !== null,
			email,
			signInHandoff: handoff,
			// The single field worth branching on: is it worth offering "use the app's account?".
			canMintToken: email !== null && handoff && this.deps.mintCliToken !== undefined,
		};
		sendJson(res, 200, body);
		await Promise.resolve();
	}

	private machineName(): string {
		try {
			return this.deps.machine?.() ?? '';
		} catch {
			return '';
		}
	}

	/**
	 * `POST /cli/token` — mint a credential of the caller's own.
	 *
	 * The two rules this route exists to keep:
	 *
	 *   * It MINTS. What comes back is a fresh `sdt_` that shows up in `snoutdata tokens list`,
	 *     can be revoked there, and lands on the cloud audit log as itself rather than as the
	 *     person. The app's own session is never returned, and no field here could carry one.
	 *   * It ASKS first, and the asking is MANNERS, NOT A BOUNDARY. Any process running as this
	 *     user can already decrypt the app's `safeStorage` (DPAPI/Keychain, user-scoped), so the
	 *     prompt prevents surprise, not attack. The sentence that stays true is "the app does not
	 *     hand over your session without asking"; never "nothing could take it".
	 *
	 * Every refusal is a RESULT, not a protocol error: `{ok: false, code, error}` with a code
	 * worth branching on, so a caller can tell "switched off, stop offering" from "they said no
	 * this time" from "the control plane is down".
	 */
	private async handleMint(req: IncomingMessage, res: ServerResponse): Promise<void> {
		if (req.method !== 'POST') {
			res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
			res.end(JSON.stringify({ ok: false, code: 'usage', error: 'POST this endpoint.' }));
			return;
		}
		let body: CliTokenRequestBody;
		try {
			const raw = await readJson(req);
			body = (raw && typeof raw === 'object' ? raw : {}) as CliTokenRequestBody;
		} catch {
			this.refuse(res, 400, 'usage', 'The request body was not JSON.');
			return;
		}
		if (!this.handoffOn()) {
			this.refuse(res, 403, 'disabled', 'Using the SnoutData app account from this computer is switched off. The person here can turn it back on in SnoutData, Settings, Agent access.');
			return;
		}
		if (this.signedInEmail() === null) {
			this.refuse(res, 401, 'not-signed-in', 'Nobody is signed in to SnoutData on this computer.');
			return;
		}
		if (!this.deps.mintCliToken) {
			this.refuse(res, 503, 'not-ready', 'This build cannot mint an access token.');
			return;
		}
		// `client` and `command` are the caller's own claims about itself. They are shown on the
		// consent card as claims, never trusted as facts, and clipped so a long one cannot push the
		// rest of the card off screen.
		const outcome = await this.deps.mintCliToken({
			client: clip(body.client, 60) || 'A program on this computer',
			command: clip(body.command, 60) || undefined,
		});
		if (!outcome.ok) {
			this.refuse(res, statusForTokenError(outcome.code), outcome.code, outcome.error);
			return;
		}
		// The user-facing Agent log answers "what has been going on here", and a credential minted
		// for something else on this computer belongs in that answer.
		try {
			this.deps.log({
				tool: 'sign_in_handoff',
				client: clip(body.client, 60) || 'A program on this computer',
				kind: 'app',
				summary: `Minted the access token "${outcome.name}" for a program on this computer`,
				mutates: true,
				outcome: { ok: true, durationMs: 0 },
			});
		} catch {
			// An unwritable log must never fail the mint the user just approved.
		}
		sendJson(res, 200, outcome);
	}

	private refuse(res: ServerResponse, status: number, code: CliTokenErrorCode, error: string): void {
		sendJson(res, status, { ok: false, code, error });
	}

	private async processMessage(message: unknown, ctx: McpRequestContext): Promise<unknown> {
		if (!message || typeof message !== 'object') {
			return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request.' } };
		}
		const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
		const isNotification = id === undefined || id === null;
		try {
			if (typeof method !== 'string') {
				throw new RpcError(-32600, 'Invalid Request: missing method.');
			}
			const result = await this.dispatchMethod(method, (params ?? {}) as Record<string, unknown>, ctx);
			// Notifications (initialized, etc.) get no response.
			return isNotification ? null : { jsonrpc: '2.0', id, result };
		} catch (err) {
			if (isNotification) {
				return null;
			}
			const code = err instanceof RpcError ? err.code : -32603;
			return { jsonrpc: '2.0', id, error: { code, message: err instanceof Error ? err.message : String(err) } };
		}
	}

	private async dispatchMethod(method: string, params: Record<string, unknown>, ctx: McpRequestContext): Promise<unknown> {
		switch (method) {
			case 'initialize': {
				const info = params.clientInfo as { name?: unknown } | undefined;
				const clientName = info && typeof info.name === 'string' && info.name.trim() ? info.name.trim() : 'unknown agent';
				this.clientName = clientName;
				// Fix the tool list for this client's session (see capabilitySnapshot), and give the
				// session its own id, so this client's name and list stay its own.
				const snapshot = this.deps.capabilities?.() ?? [];
				this.capabilitySnapshot = snapshot;
				ctx.issued = this.openSession(clientName, snapshot);
				ctx.session = this.sessions.get(ctx.issued);
				return {
					protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
					capabilities: { tools: { listChanged: false } },
					serverInfo: this.deps.serverInfo,
					// How to work with this app, handed over on the wire rather than on a command line.
					// `instructions` is the transport's own place for this, which is why it is used
					// here instead of a launch flag: it reaches EVERY client, including the two
					// whose MCP handoff is manual and which therefore never see a flag of ours, and
					// it cannot be mangled by a Windows .cmd shim re-parsing a multi-line argument.
					instructions: agentHouseRules({
						serverName: MCP_SERVER_NAME,
						form: ctx.oneTool ? 'one' : 'full',
						canDraw: snapshot.some((spec) => spec.name === 'show_in_app'),
					}),
				};
			}
			case 'notifications/initialized':
			case 'initialized':
				return {};
			case 'ping':
				return {};
			case 'tools/list':
				return { tools: ctx.oneTool ? [ONE_TOOL] : this.core.toolList(this.caller(ctx)) };
			case 'tools/call': {
				const name = String(params.name ?? '');
				const args = (params.arguments ?? {}) as Record<string, unknown>;
				const output = ctx.oneTool ? await this.callOne(name, args, ctx) : await this.core.call(name, args, this.caller(ctx));
				return { content: [{ type: 'text', text: output.text }], isError: output.isError ?? false };
			}
			default:
				throw new RpcError(-32601, `Method not found: ${method}`);
		}
	}

}


/** Trim a caller's claim about itself to something a card can show. */
function clip(value: unknown, max: number): string {
	const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
	return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/**
 * The HTTP status for a mint refusal. The CODE is the contract and the status is a coarse index of
 * it, so a caller that only reads the status still branches roughly right.
 */
function statusForTokenError(code: CliTokenErrorCode): number {
	switch (code) {
		case 'usage':
			return 400;
		case 'not-signed-in':
			return 401;
		case 'disabled':
		case 'declined':
			return 403;
		case 'timeout':
			return 408;
		case 'not-ready':
			return 503;
		case 'forbidden':
			return 403;
		case 'network':
			return 504;
		case 'server':
		default:
			return 502;
	}
}


/**
 * Whether a request's Host header names this listener: `127.0.0.1:<port>` or `localhost:<port>`
 * (the server binds 127.0.0.1 only). A DNS-rebinding page arrives with its own name here.
 */
export function mcpHostAllowed(host: string | undefined, port: number): boolean {
	const value = (host ?? '').toLowerCase();
	return port > 0 && (value === `127.0.0.1:${port}` || value === `localhost:${port}`);
}

function isLocalOrigin(origin: string): boolean {
	try {
		const host = new URL(origin).hostname;
		return host === '127.0.0.1' || host === 'localhost' || host === '::1';
	} catch {
		return false;
	}
}

/** The bearer a request carries, or null when it carries none. */
function bearerOf(req: IncomingMessage): string | null {
	const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
	return match ? match[1] : null;
}

/**
 * Constant time in the CONTENT of both strings and in their lengths: each is reduced to a fixed-size
 * HMAC under a per-process key first, so neither an early length check nor a byte-by-byte compare
 * says how close a guess was.
 */
function safeEqual(a: string, b: string): boolean {
	const ah = createHmac('sha256', COMPARE_KEY).update(a).digest();
	const bh = createHmac('sha256', COMPARE_KEY).update(b).digest();
	return timingSafeEqual(ah, bh);
}

const COMPARE_KEY = randomBytes(32);
