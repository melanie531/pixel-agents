import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type * as vscode from 'vscode';
import type { AgentState } from './types.js';
import { startFileWatching, readNewLines } from './fileWatcher.js';
import {
	OPENCLAW_SCAN_INTERVAL_MS,
	OPENCLAW_SESSION_STALE_MS,
	OPENCLAW_PROJECT_PATTERN,
} from './constants.js';

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

/**
 * Scans ~/.claude/projects/ for OpenClaw-spawned Claude Code sessions
 * and creates virtual agents (no terminal) for active ones.
 */
export function startOpenClawScanner(
	nextAgentIdRef: { current: number },
	agents: Map<number, AgentState>,
	knownOpenClawFiles: Set<string>,
	fileWatchers: Map<number, fs.FSWatcher>,
	pollingTimers: Map<number, ReturnType<typeof setInterval>>,
	waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
	permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
	webview: vscode.Webview | undefined,
	persistAgents: () => void,
): ReturnType<typeof setInterval> {
	// Run once immediately, then on interval
	scanOpenClawSessions(
		nextAgentIdRef, agents, knownOpenClawFiles,
		fileWatchers, pollingTimers, waitingTimers, permissionTimers,
		webview, persistAgents,
	);

	return setInterval(() => {
		scanOpenClawSessions(
			nextAgentIdRef, agents, knownOpenClawFiles,
			fileWatchers, pollingTimers, waitingTimers, permissionTimers,
			webview, persistAgents,
		);
	}, OPENCLAW_SCAN_INTERVAL_MS);
}

function scanOpenClawSessions(
	nextAgentIdRef: { current: number },
	agents: Map<number, AgentState>,
	knownOpenClawFiles: Set<string>,
	fileWatchers: Map<number, fs.FSWatcher>,
	pollingTimers: Map<number, ReturnType<typeof setInterval>>,
	waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
	permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
	webview: vscode.Webview | undefined,
	persistAgents: () => void,
): void {
	// Find all OpenClaw project directories
	let projectDirs: string[];
	try {
		projectDirs = fs.readdirSync(CLAUDE_PROJECTS_DIR)
			.filter(name => name.includes(OPENCLAW_PROJECT_PATTERN))
			.map(name => path.join(CLAUDE_PROJECTS_DIR, name));
	} catch { return; }

	const now = Date.now();

	// Collect all active JSONL files across OpenClaw project dirs
	for (const projectDir of projectDirs) {
		let files: string[];
		try {
			files = fs.readdirSync(projectDir)
				.filter(f => f.endsWith('.jsonl'))
				.map(f => path.join(projectDir, f));
		} catch { continue; }

		for (const file of files) {
			// Skip files we already track
			if (knownOpenClawFiles.has(file)) continue;

			// Only pick up recently modified files (active sessions)
			let stat: fs.Stats;
			try { stat = fs.statSync(file); } catch { continue; }
			const age = now - stat.mtimeMs;
			if (age > OPENCLAW_SESSION_STALE_MS) continue;

			// New active OpenClaw session found
			knownOpenClawFiles.add(file);
			createOpenClawAgent(
				file, projectDir, nextAgentIdRef, agents,
				fileWatchers, pollingTimers, waitingTimers, permissionTimers,
				webview, persistAgents,
			);
		}
	}

	// Clean up stale OpenClaw agents (collect IDs first to avoid Map mutation during iteration)
	const staleOpenClawIds: number[] = [];
	for (const [agentId, agent] of agents) {
		if (agent.source !== 'openclaw') continue;

		let stat: fs.Stats;
		try { stat = fs.statSync(agent.jsonlFile); } catch {
			staleOpenClawIds.push(agentId);
			continue;
		}
		const age = now - stat.mtimeMs;
		if (age > OPENCLAW_SESSION_STALE_MS) {
			staleOpenClawIds.push(agentId);
		}
	}
	for (const agentId of staleOpenClawIds) {
		removeOpenClawAgent(agentId, agents, knownOpenClawFiles, fileWatchers, pollingTimers, waitingTimers, permissionTimers, webview);
		persistAgents();
	}
}

function createOpenClawAgent(
	jsonlFile: string,
	projectDir: string,
	nextAgentIdRef: { current: number },
	agents: Map<number, AgentState>,
	fileWatchers: Map<number, fs.FSWatcher>,
	pollingTimers: Map<number, ReturnType<typeof setInterval>>,
	waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
	permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
	webview: vscode.Webview | undefined,
	persistAgents: () => void,
): void {
	const id = nextAgentIdRef.current++;

	// Derive a short label from the project dir name
	// e.g. "-Users-peiyaoli--openclaw-workspace-blog-fix" → "blog-fix"
	const dirBasename = path.basename(projectDir);
	const openclawIdx = dirBasename.indexOf(OPENCLAW_PROJECT_PATTERN);
	let label = 'OpenClaw';
	if (openclawIdx >= 0) {
		const suffix = dirBasename.slice(openclawIdx + OPENCLAW_PROJECT_PATTERN.length);
		// After the pattern, there may be "workspace" or "workspace-<subtask>"
		const parts = suffix.split('-').filter(Boolean);
		if (parts.length > 1 && parts[0] === 'workspace') {
			label = parts.slice(1).join('-') || 'OpenClaw';
		} else if (parts.length > 0 && parts[0] !== 'workspace') {
			label = parts.join('-');
		}
	}

	const agent: AgentState = {
		id,
		projectDir,
		jsonlFile,
		fileOffset: 0,
		lineBuffer: '',
		activeToolIds: new Set(),
		activeToolStatuses: new Map(),
		activeToolNames: new Map(),
		activeSubagentToolIds: new Map(),
		activeSubagentToolNames: new Map(),
		isWaiting: false,
		permissionSent: false,
		hadToolsInTurn: false,
		folderName: `🦞 ${label}`,
		source: 'openclaw',
	};

	agents.set(id, agent);
	persistAgents();

	console.log(`[Pixel Agents] OpenClaw agent ${id}: tracking ${path.basename(jsonlFile)} (${label})`);
	webview?.postMessage({ type: 'agentCreated', id, folderName: agent.folderName, source: 'openclaw' });

	startFileWatching(id, jsonlFile, agents, fileWatchers, pollingTimers, waitingTimers, permissionTimers, webview);
	readNewLines(id, agents, waitingTimers, permissionTimers, webview);
}

function removeOpenClawAgent(
	agentId: number,
	agents: Map<number, AgentState>,
	knownOpenClawFiles: Set<string>,
	fileWatchers: Map<number, fs.FSWatcher>,
	pollingTimers: Map<number, ReturnType<typeof setInterval>>,
	waitingTimers: Map<number, ReturnType<typeof setTimeout>>,
	permissionTimers: Map<number, ReturnType<typeof setTimeout>>,
	webview: vscode.Webview | undefined,
): void {
	const agent = agents.get(agentId);
	if (!agent) return;

	console.log(`[Pixel Agents] OpenClaw agent ${agentId}: removing (stale or gone)`);

	// Remove from tracking
	knownOpenClawFiles.delete(agent.jsonlFile);

	// Stop file watching
	fileWatchers.get(agentId)?.close();
	fileWatchers.delete(agentId);
	const pt = pollingTimers.get(agentId);
	if (pt) { clearInterval(pt); }
	pollingTimers.delete(agentId);
	try { fs.unwatchFile(agent.jsonlFile); } catch { /* ignore */ }

	agents.delete(agentId);
	webview?.postMessage({ type: 'agentClosed', id: agentId });
}
