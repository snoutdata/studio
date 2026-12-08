/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ONE_TOOL_NAME } from '../shared/agentHouseRules';
import { CLIENT_HEADER } from './agentApi';
import { writePrivateFile } from './privateFile';

/*
 * The snout-plugin agent skill's text, for an agent the user runs themselves (agentSkill.ts).
 * The skill says how to ASK the app for its tools with curl, and names
 * none of them, so a session that never touches the app pays for one line of description; each
 * call goes over plain HTTP to the app's own server, through the same core, the same approvals and
 * the same audit as MCP. No script: the app is already a server, and curl is on every system we
 * ship to (Windows 10 and 11 too). The token never shows on a command line or in the transcript:
 * curl sends the header from an owner-only file (`-H @file`).
 *
 * The agent console has no skill: its agents get the one-tool MCP, which does the same with no
 * shell and no prompt of the agent's own (2026-12-06).
 */

/** What the skill's curl lines are made of. */
export interface SkillTextOptions {
	/** The app's server, `http://127.0.0.1:<port>`; the skill is rewritten when the port moves. */
	origin: string;
	/** The header file curl sends (`-H @file`): the token, never on a command line. */
	header: string;
	/** Who the approval card and the audit name (the agent's label). */
	client: string;
	/** Windows, for an agent that runs PowerShell: `curl.exe` (in Windows PowerShell 5.1 `curl` is
	 *  another command), and the JSON on standard input, since Windows PowerShell drops the double
	 *  quotes from an argument it hands to a program. */
	windows?: boolean;
}

/** The start every call shares: the URL, the token file and who is asking. */
function curlCall(opts: SkillTextOptions, path: string, rest = ''): string {
	const header = opts.header.replace(/\\/g, '/');
	return `${opts.windows ? 'curl.exe' : 'curl'} -sS ${opts.origin}${path} -H "@${header}" -H "${CLIENT_HEADER}: ${opts.client} (${ONE_TOOL_NAME})"${rest}`;
}

/** The call line for a tool, in the form this agent's shell takes it. */
function toolCall(opts: SkillTextOptions, json: string): string {
	return opts.windows
		? `'${json}' | ${curlCall(opts, '/api/<tool>', ' --data-binary "@-"')}`
		: curlCall(opts, '/api/<tool>', ` --data-binary '${json}'`);
}

/** The skill. It names no tool: the list is asked for, never shipped (2026-12-05). */
export function skillMd(opts: SkillTextOptions): string {
	const fence = opts.windows ? 'powershell' : 'sh';
	const json = opts.windows
		? `Send the JSON on standard input, as above, never as an argument: Windows PowerShell drops the
double quotes from an argument. Write any character outside ASCII in it as a \\u escape. Call it
\`curl.exe\`, since \`curl\` in Windows PowerShell is another command.`
		: 'For long JSON, send it on standard input instead, with `--data-binary @-`.';
	return `---
name: ${ONE_TOOL_NAME}
description: Use when the user asks to work with a database they have in SnoutData Studio, or to use SnoutData Studio itself (tabs, results, monitors, Cloud projects, showing them things). Studio is the app on this computer that holds their databases; go through it, never a database CLI or a connection string. Ask it what it can do with curl; it lists nothing up front.
---

# SnoutData Studio

SnoutData Studio runs on this computer, and its own server is your way into it: the user's
databases (the ones they exposed to agents) and the app itself. It answers while the app is open
with agent access on.
Use it when the user asks you to work with one of their databases in SnoutData, or to use the app.
For those databases, go through the app, never a database CLI or a connection string: the user's
credentials stay in the app and are never given to you.

## Asking for the tools

The tools are not listed here. Ask the app for them, one domain at a time. Every call sends the
app's token from a file (\`-H "@..."\`), so the token never shows, and says who you are; keep both
headers as they are.

1. The domains, one line each:

\`\`\`${fence}
${curlCall(opts, '/manual')}
\`\`\`

2. One domain's tools, each tagged read or change, with its arguments:

\`\`\`${fence}
${curlCall(opts, '/manual', ' -G -d domain=<domain>')}
\`\`\`

3. Call one tool, with its arguments as one JSON object (\`{}\` when there are none):

\`\`\`${fence}
${toolCall(opts, '{"connection": "...", "sql": "..."}')}
\`\`\`

${json}

## What comes back

The tool's answer, as text. A refusal or a failure is \`{"error": "..."}\`: tell the user what it
says (often a switch for them in Settings, Agent access) rather than going around the app.

If curl cannot connect: when you run commands in a sandbox without network access, run it again
with network access. Otherwise the app is closed or agent access is off: ask the user to open
SnoutData Studio with agent access on in Settings, Agent access.

A tool tagged change asks the user in the app before it runs. If they say no, do not try again
unless they ask you to.
`;
}

/** The same in one paragraph, for an agent that reads no skills: the user pastes it as a prompt. */
export function skillPrompt(opts: SkillTextOptions): string {
	return `When I ask you to work with one of my databases in SnoutData Studio, or to use SnoutData Studio, go through the app on this computer (never a database CLI or a connection string; my credentials stay in the app). Ask it what it can do: ${curlCall(opts, '/manual')} lists the domains, the same with -G -d domain=<domain> added lists one domain's tools, and ${toolCall(opts, '<json>')} calls one${opts.windows ? ' (the JSON on standard input, never as an argument, anything outside ASCII as a \\u escape)' : ''}. A tool tagged change asks me in the app first; if I say no, do not try again unless I ask.\n`;
}

/** The header file's line curl sends: the broker token, never on a command line. */
export function headerLine(token: string): string {
	return `Authorization: Bearer ${token}\n`;
}
