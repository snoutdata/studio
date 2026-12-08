/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { AgentCaller, AgentToolCore } from './agentTools';
import type { CapabilitySpec } from '../shared/capabilities';

/*
 * The UTCP/HTTP door to the agent tool core: the same tools as MCP,
 * answered by the same core, on the same listener and after the same auth, so nothing here can
 * run, refuse or record a call differently from MCP.
 *
 *   GET  /manual              the domains, one line each; no tool names
 *   GET  /manual?domain=<d>   that domain's tools, tagged read or change, with their arguments
 *   GET  /utcp                the UTCP 1.0.1 manual (address and token as variables, never values)
 *   GET  /utcp?tool=<t>&format=line   that tool's call as one plain line, for a script with no JSON parser
 *   POST /api/<tool>          a call: a JSON body, or query parameters (the body wins)
 *
 * A call answers the same text MCP's tools/call does: 200 with it, or 422 `{error}` when the tool
 * says it failed or was refused; an unknown tool is 404 and a body that is not JSON 400. The
 * client names itself with `x-snoutdata-client`, which is what an approval card and the audit
 * trail show.
 */

export const MANUAL_ENDPOINT = '/manual';
export const UTCP_ENDPOINT = '/utcp';
export const API_PREFIX = '/api/';
/** The header a client names itself with, as an MCP client does in `initialize`. */
export const CLIENT_HEADER = 'x-snoutdata-client';

/** Cap request bodies so a stray client can't exhaust memory. */
const MAX_BODY = 1_000_000;

export interface AgentApiContext {
	core: AgentToolCore;
	/** The capabilities as they stand now: the API reads them fresh on every request. */
	capabilities(): CapabilitySpec[];
	/** The app's version, the UTCP manual's `manual_version`. */
	version: string;
}

/** Is this one of the API's routes? Asked after auth, so an unauthenticated caller learns nothing. */
export function isAgentApiRoute(url: string): boolean {
	return url === MANUAL_ENDPOINT || url === UTCP_ENDPOINT || url.startsWith(API_PREFIX);
}

/** Answer one API request. The caller has already passed the Host/Origin guards and the bearer. */
export async function handleAgentApi(req: IncomingMessage, res: ServerResponse, url: string, query: string, ctx: AgentApiContext): Promise<void> {
	const params = new URLSearchParams(query);
	const caller: AgentCaller = { transport: 'api', clientName: clientName(req), catalogue: ctx.capabilities() };
	if (url === MANUAL_ENDPOINT) {
		if (!allow(req, res, ['GET'])) {
			return;
		}
		const output = ctx.core.manual(caller, params.get('domain') || undefined, `${MANUAL_ENDPOINT}?domain=<domain>`);
		sendText(res, output.isError ? 404 : 200, output.text);
		return;
	}
	if (url === UTCP_ENDPOINT) {
		if (!allow(req, res, ['GET'])) {
			return;
		}
		const tool = params.get('tool');
		if (tool) {
			const line = ctx.core.templateLine(caller, tool);
			if (!line) {
				sendJson(res, 404, { error: `No tool "${tool}".` });
				return;
			}
			if (params.get('format') === 'line') {
				sendText(res, 200, line);
				return;
			}
		}
		sendJson(res, 200, ctx.core.utcpManual(caller, ctx.version));
		return;
	}
	// POST /api/<tool>
	if (!allow(req, res, ['POST', 'GET'])) {
		return;
	}
	const name = decodeURIComponent(url.slice(API_PREFIX.length));
	if (!ctx.core.templateLine(caller, name)) {
		// Never the list of tools: the manual is how it is asked for.
		sendJson(res, 404, { error: `No tool "${name}". GET ${MANUAL_ENDPOINT} lists the domains, and ${MANUAL_ENDPOINT}?domain=<domain> their tools.` });
		return;
	}
	let body: unknown;
	try {
		body = req.method === 'POST' ? await readJson(req) : {};
	} catch {
		sendJson(res, 400, { error: 'The body is not JSON.' });
		return;
	}
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		sendJson(res, 400, { error: 'The arguments are one JSON object.' });
		return;
	}
	const args: Record<string, unknown> = { ...Object.fromEntries(params), ...(body as Record<string, unknown>) };
	const output = await ctx.core.call(name, args, caller);
	if (output.isError) {
		sendJson(res, 422, { error: output.text });
		return;
	}
	sendText(res, 200, output.text);
}

/** The client's own name for itself, clipped so a long one cannot push a card's text off screen. */
function clientName(req: IncomingMessage): string {
	const raw = req.headers[CLIENT_HEADER];
	const text = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
	if (!text) {
		return 'unknown agent';
	}
	return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

function allow(req: IncomingMessage, res: ServerResponse, methods: string[]): boolean {
	if (methods.includes(req.method ?? '')) {
		return true;
	}
	res.writeHead(405, { 'content-type': 'application/json', allow: methods.join(', ') });
	res.end(JSON.stringify({ error: `Use ${methods.join(' or ')}.` }));
	return false;
}

function sendText(res: ServerResponse, status: number, text: string): void {
	res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
	res.end(text.endsWith('\n') ? text : `${text}\n`);
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'content-type': 'application/json' });
	res.end(JSON.stringify(body));
}

export function readJson(req: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let raw = '';
		req.on('data', (chunk: Buffer) => {
			raw += chunk;
			if (raw.length > MAX_BODY) {
				reject(new Error('Request body too large.'));
				req.destroy();
			}
		});
		req.on('end', () => {
			try {
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				reject(new Error('Invalid JSON body.'));
			}
		});
		req.on('error', reject);
	});
}
