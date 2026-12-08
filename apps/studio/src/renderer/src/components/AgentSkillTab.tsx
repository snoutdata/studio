/*---------------------------------------------------------------------------------------------
 *  Copyright (c) 2026 SNOUTDATA INC. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useState } from 'react';
import { Icon } from './Icon';
import { rich, useT } from '../i18n';
import { SKILL_AGENTS, type AgentSkillAnswer, type AgentSkillStatus, type SkillAgent } from '../../../shared/agentSkill';

/**
 * Settings, Agent access, Skill: the snout-plugin agent skill for an agent the user runs themselves.
 * Install it for one agent, for the whole account or one project, see
 * the SKILL.md it writes and edit an installed one, or copy the instructions or the prompt by hand
 * for any other agent.
 */
export function AgentSkillTab(): JSX.Element {
	const t = useT();
	const [status, setStatus] = useState<AgentSkillStatus | null>(null);
	const [agent, setAgent] = useState<SkillAgent>('claude');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [showDefault, setShowDefault] = useState(false);
	/** The installed SKILL.md being edited: its folder and the text as the user has it now. */
	const [editing, setEditing] = useState<{ dir: string; text: string } | null>(null);

	useEffect(() => {
		void window.sqlApi.mcp.skill.status().then(setStatus).catch(() => setStatus(null));
	}, []);

	async function act(action: () => Promise<AgentSkillAnswer | null>): Promise<void> {
		setBusy(true);
		setError(null);
		try {
			const answer = await action();
			if (answer) {
				setStatus(answer.status);
				if (answer.error) {
					setError(t(`settingsAgent.skillError.${answer.error.code}`, { detail: answer.error.detail }));
				}
			}
		} finally {
			setBusy(false);
		}
	}

	async function startEdit(dir: string): Promise<void> {
		setError(null);
		const text = await window.sqlApi.mcp.skill.read(dir);
		if (text === null) {
			setError(t('settingsAgent.skillError.notInstalled', { detail: dir }));
			return;
		}
		setEditing({ dir, text });
	}

	async function saveEdit(): Promise<void> {
		if (!editing) {
			return;
		}
		const { dir, text } = editing;
		let saved = false;
		await act(async () => {
			const answer = await window.sqlApi.mcp.skill.save(dir, text);
			saved = !answer.error;
			return answer;
		});
		if (saved) {
			setEditing(null);
		}
	}

	async function resetEdit(): Promise<void> {
		if (!editing) {
			return;
		}
		const { dir } = editing;
		await act(() => window.sqlApi.mcp.skill.reset(dir));
		const text = await window.sqlApi.mcp.skill.read(dir);
		setEditing(text === null ? null : { dir, text });
	}

	async function installInProject(): Promise<void> {
		const folder = await window.sqlApi.mcp.skill.pickProject();
		if (folder) {
			await act(() => window.sqlApi.mcp.skill.install(agent, 'project', folder));
		}
	}

	async function copy(text: string, key: string): Promise<void> {
		try {
			await navigator.clipboard.writeText(text);
			setCopiedKey(key);
			setTimeout(() => setCopiedKey((k) => (k === key ? null : k)), 1500);
		} catch {
			// Clipboard denied: the text is on screen to select by hand.
		}
	}

	if (!status) {
		return <div className="muted">{t('settings.common.loading')}</div>;
	}

	const copyLabel = (key: string, labelKey: string): string => (copiedKey === key ? t('settings.common.copied') : t(labelKey));

	return (
		<>
			<fieldset className="agent-skill">
				<legend>{t('settingsAgent.skillLegend')}</legend>
				<div className="muted small">{rich(t('settingsAgent.skillHelp'))}</div>
				<label>
					{t('settingsAgent.skillAgent')}
					<select value={agent} onChange={(e) => setAgent(e.target.value as SkillAgent)}>
						{SKILL_AGENTS.map((id) => <option key={id} value={id}>{t(`settingsAgent.skillAgents.${id}`)}</option>)}
					</select>
				</label>
				<p className="field-hint">{t('settingsAgent.skillWhere', { path: status.globalDirs[agent] })}</p>
				<div>
					<button type="button" className="link-btn" aria-expanded={showDefault} onClick={() => setShowDefault((v) => !v)}>
						<Icon name={showDefault ? 'chevron-down' : 'chevron-right'} /> {t(showDefault ? 'settingsAgent.skillHide' : 'settingsAgent.skillShow')}
					</button>
				</div>
				{showDefault && <pre className="mcp-snippet agent-skill-preview">{status.defaults[agent]}</pre>}
				<div className="modal-actions">
					<button type="button" className="primary" disabled={busy} onClick={() => void act(() => window.sqlApi.mcp.skill.install(agent, 'global'))}>
						<Icon name="cloud-download" /> {t('settingsAgent.skillInstallGlobal')}
					</button>
					<button type="button" className="secondary" disabled={busy} onClick={() => void installInProject()}>
						<Icon name="folder-opened" /> {t('settingsAgent.skillInstallProject')}
					</button>
				</div>
				{error && <p className="field-hint agent-skill-error" role="alert">{error}</p>}
			</fieldset>

			<fieldset>
				<legend>{t('settingsAgent.skillInstalledLegend')}</legend>
				{status.installs.length === 0 && <div className="muted small">{t('settingsAgent.skillNone')}</div>}
				{status.installs.length > 0 && (
					<ul className="agent-skill-installs">
						{status.installs.map((install) => (
							<li key={install.dir}>
								<span className="agent-skill-install-text">
									<strong>{t(`settingsAgent.skillAgents.${install.agent}`)}</strong>
									<span className="muted small"> {t(`settingsAgent.skillScope.${install.scope}`)}{status.edited.includes(install.dir) ? `, ${t('settingsAgent.skillEdited')}` : ''}</span>
									<code className="agent-skill-path">{install.dir}</code>
								</span>
								<button type="button" className="secondary" disabled={busy || editing?.dir === install.dir} onClick={() => void startEdit(install.dir)}>
									<Icon name="edit" /> {t('settingsAgent.skillEdit')}
								</button>
								<button type="button" className="secondary" disabled={busy} onClick={() => {
									if (editing?.dir === install.dir) {
										setEditing(null);
									}
									void act(() => window.sqlApi.mcp.skill.remove(install.dir));
								}}>
									{t('settingsAgent.skillRemove')}
								</button>
							</li>
						))}
					</ul>
				)}
				{editing && (
					<div className="agent-skill-editor">
						<label>
							{t('settingsAgent.skillEditLabel')}
							<textarea value={editing.text} spellCheck={false} rows={18} onChange={(e) => setEditing({ dir: editing.dir, text: e.target.value })} />
						</label>
						<p className="field-hint">{t('settingsAgent.skillEditHelp', { path: editing.dir })}</p>
						<div className="modal-actions">
							<button type="button" className="primary" disabled={busy} onClick={() => void saveEdit()}>{t('settings.common.save')}</button>
							<button type="button" className="secondary" disabled={busy} onClick={() => void resetEdit()}>{t('settingsAgent.skillReset')}</button>
							<button type="button" className="secondary" disabled={busy} onClick={() => setEditing(null)}>{t('settings.common.cancel')}</button>
						</div>
					</div>
				)}
			</fieldset>

			<fieldset>
				<legend>{t('settingsAgent.skillCopyLegend')}</legend>
				<div className="muted small">{t('settingsAgent.skillCopyHelp')}</div>
				<pre className="mcp-snippet">{status.texts.prompt}</pre>
				<div className="modal-actions">
					<button type="button" className="secondary" onClick={() => void copy(status.texts.prompt, 'prompt')}><Icon name="copy" /> {copyLabel('prompt', 'settingsAgent.skillCopyPrompt')}</button>
					<button type="button" className="secondary" onClick={() => void copy(status.texts.instructions, 'instructions')}><Icon name="copy" /> {copyLabel('instructions', 'settingsAgent.skillCopyInstructions')}</button>
				</div>
			</fieldset>
		</>
	);
}
