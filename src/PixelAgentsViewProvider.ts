import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { AgentState } from './types.js';
import {
	launchNewTerminal,
	removeAgent,
	restoreAgents,
	persistAgents,
	sendExistingAgents,
	sendLayout,
	getProjectDirPath,
} from './agentManager.js';
import { ensureProjectScan } from './fileWatcher.js';
import { startOpenClawScanner } from './openclawScanner.js';
import { loadFurnitureAssets, sendAssetsToWebview, loadFloorTiles, sendFloorTilesToWebview, loadWallTiles, sendWallTilesToWebview, loadCharacterSprites, sendCharacterSpritesToWebview, loadDefaultLayout } from './assetLoader.js';
import { WORKSPACE_KEY_AGENT_SEATS, GLOBAL_KEY_SOUND_ENABLED, SESSION_STALE_CHECK_INTERVAL_MS, SESSION_STALE_TIMEOUT_MS } from './constants.js';
import { writeLayoutToFile, readLayoutFromFile, watchLayoutFile } from './layoutPersistence.js';
import type { LayoutWatcher } from './layoutPersistence.js';

export class PixelAgentsViewProvider implements vscode.WebviewViewProvider {
	nextAgentId = { current: 1 };
	nextTerminalIndex = { current: 1 };
	agents = new Map<number, AgentState>();
	webviewView: vscode.WebviewView | undefined;

	// Per-agent timers
	fileWatchers = new Map<number, fs.FSWatcher>();
	pollingTimers = new Map<number, ReturnType<typeof setInterval>>();
	waitingTimers = new Map<number, ReturnType<typeof setTimeout>>();
	jsonlPollTimers = new Map<number, ReturnType<typeof setInterval>>();
	permissionTimers = new Map<number, ReturnType<typeof setTimeout>>();

	// /clear detection: project-level scan for new JSONL files
	activeAgentId = { current: null as number | null };
	knownJsonlFiles = new Set<string>();
	projectScanTimer = { current: null as ReturnType<typeof setInterval> | null };

	// OpenClaw session scanning
	knownOpenClawFiles = new Set<string>();
	openClawScanTimer: ReturnType<typeof setInterval> | null = null;

	// Session staleness checker (auto-remove inactive agents)
	stalenessTimer: ReturnType<typeof setInterval> | null = null;

	// Bundled default layout (loaded from assets/default-layout.json)
	defaultLayout: Record<string, unknown> | null = null;

	// Cross-window layout sync
	layoutWatcher: LayoutWatcher | null = null;

	// Pop-out panel webview (separate window)
	private popOutWebview: vscode.Webview | undefined;
	private popOutDisposables: vscode.Disposable[] = [];

	constructor(private readonly context: vscode.ExtensionContext) {}

	private get extensionUri(): vscode.Uri {
		return this.context.extensionUri;
	}

	/**
	 * Returns a broadcasting Proxy: any postMessage() call is forwarded to
	 * BOTH the panel webview and the pop-out webview (if attached).
	 * Because the Proxy captures `self`, closures that store this reference
	 * will always broadcast to the current set of webviews at call time.
	 */
	private get webview(): vscode.Webview | undefined {
		const panelWv = this.webviewView?.webview;
		if (!panelWv && !this.popOutWebview) return undefined;
		const primary = panelWv ?? this.popOutWebview;
		if (!primary) return undefined;
		const self = this;
		return new Proxy(primary, {
			get(target, prop, receiver) {
				if (prop === 'postMessage') {
					return (message: unknown): Thenable<boolean> => {
						self.popOutWebview?.postMessage(message);
						const panel = self.webviewView?.webview;
						if (panel) return panel.postMessage(message);
						return Promise.resolve(true);
					};
				}
				const current = self.webviewView?.webview ?? self.popOutWebview ?? target;
				return Reflect.get(current, prop, receiver);
			},
		});
	}


	private persistAgents = (): void => {
		persistAgents(this.agents, this.context);
	};

	resolveWebviewView(webviewView: vscode.WebviewView) {
		this.webviewView = webviewView;
		webviewView.webview.options = { enableScripts: true };
		webviewView.webview.html = getWebviewContent(webviewView.webview, this.extensionUri);

		webviewView.webview.onDidReceiveMessage(async (message) => {
			if (message.type === 'openClaude') {
				await launchNewTerminal(
					this.nextAgentId, this.nextTerminalIndex,
					this.agents, this.activeAgentId, this.knownJsonlFiles,
					this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
					this.jsonlPollTimers, this.projectScanTimer,
					this.webview, this.persistAgents,
					message.folderPath as string | undefined,
				);
			} else if (message.type === 'focusAgent') {
				const agent = this.agents.get(message.id);
				if (agent?.terminalRef) {
					agent.terminalRef.show();
				}
			} else if (message.type === 'closeAgent') {
				const agent = this.agents.get(message.id);
				if (agent?.terminalRef) {
					agent.terminalRef.dispose();
				}
			} else if (message.type === 'saveAgentSeats') {
				// Store seat assignments in a separate key (never touched by persistAgents)
				console.log(`[Pixel Agents] saveAgentSeats:`, JSON.stringify(message.seats));
				this.context.workspaceState.update(WORKSPACE_KEY_AGENT_SEATS, message.seats);
			} else if (message.type === 'saveLayout') {
				this.layoutWatcher?.markOwnWrite();
				writeLayoutToFile(message.layout as Record<string, unknown>);
			} else if (message.type === 'setSoundEnabled') {
				this.context.globalState.update(GLOBAL_KEY_SOUND_ENABLED, message.enabled);
			} else if (message.type === 'webviewReady') {
				restoreAgents(
					this.context,
					this.nextAgentId, this.nextTerminalIndex,
					this.agents, this.knownJsonlFiles, this.knownOpenClawFiles,
					this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
					this.jsonlPollTimers, this.projectScanTimer, this.activeAgentId,
					this.webview, this.persistAgents,
				);
				// Send persisted settings to webview
				const soundEnabled = this.context.globalState.get<boolean>(GLOBAL_KEY_SOUND_ENABLED, true);
				this.webview?.postMessage({ type: 'settingsLoaded', soundEnabled });

				// Send workspace folders to webview (only when multi-root)
				const wsFolders = vscode.workspace.workspaceFolders;
				if (wsFolders && wsFolders.length > 1) {
					this.webview?.postMessage({
						type: 'workspaceFolders',
						folders: wsFolders.map(f => ({ name: f.name, path: f.uri.fsPath })),
					});
				}

				// Ensure project scan runs even with no restored agents (to adopt external terminals)
				const projectDir = getProjectDirPath();
				const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
				console.log('[Extension] workspaceRoot:', workspaceRoot);
				console.log('[Extension] projectDir:', projectDir);
				if (projectDir) {
					ensureProjectScan(
						projectDir, this.knownJsonlFiles, this.projectScanTimer, this.activeAgentId,
						this.nextAgentId, this.agents,
						this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
						this.webview, this.persistAgents,
					);

					// Load furniture assets BEFORE sending layout
					(async () => {
						try {
							console.log('[Extension] Loading furniture assets...');
							const extensionPath = this.extensionUri.fsPath;
							console.log('[Extension] extensionPath:', extensionPath);

							// Check bundled location first: extensionPath/dist/assets/
							const bundledAssetsDir = path.join(extensionPath, 'dist', 'assets');
							let assetsRoot: string | null = null;
							if (fs.existsSync(bundledAssetsDir)) {
								console.log('[Extension] Found bundled assets at dist/');
								assetsRoot = path.join(extensionPath, 'dist');
							} else if (workspaceRoot) {
								// Fall back to workspace root (development or external assets)
								console.log('[Extension] Trying workspace for assets...');
								assetsRoot = workspaceRoot;
							}

							if (!assetsRoot) {
								console.log('[Extension] ⚠️  No assets directory found');
								if (this.webview) {
									sendLayout(this.context, this.webview, this.defaultLayout);
									this.startLayoutWatcher();
								}
								return;
							}

							console.log('[Extension] Using assetsRoot:', assetsRoot);

							// Load bundled default layout
							this.defaultLayout = loadDefaultLayout(assetsRoot);

							// Load character sprites
							const charSprites = await loadCharacterSprites(assetsRoot);
							if (charSprites && this.webview) {
								console.log('[Extension] Character sprites loaded, sending to webview');
								sendCharacterSpritesToWebview(this.webview, charSprites);
							}

							// Load floor tiles
							const floorTiles = await loadFloorTiles(assetsRoot);
							if (floorTiles && this.webview) {
								console.log('[Extension] Floor tiles loaded, sending to webview');
								sendFloorTilesToWebview(this.webview, floorTiles);
							}

							// Load wall tiles
							const wallTiles = await loadWallTiles(assetsRoot);
							if (wallTiles && this.webview) {
								console.log('[Extension] Wall tiles loaded, sending to webview');
								sendWallTilesToWebview(this.webview, wallTiles);
							}

							const assets = await loadFurnitureAssets(assetsRoot);
							if (assets && this.webview) {
								console.log('[Extension] ✅ Assets loaded, sending to webview');
								sendAssetsToWebview(this.webview, assets);
							}
						} catch (err) {
							console.error('[Extension] ❌ Error loading assets:', err);
						}
						// Always send saved layout (or null for default)
						if (this.webview) {
							console.log('[Extension] Sending saved layout');
							sendLayout(this.context, this.webview, this.defaultLayout);
							this.startLayoutWatcher();
						}
					})();
				} else {
					// No project dir — still try to load floor/wall tiles, then send saved layout
					(async () => {
						try {
							const ep = this.extensionUri.fsPath;
							const bundled = path.join(ep, 'dist', 'assets');
							if (fs.existsSync(bundled)) {
								const distRoot = path.join(ep, 'dist');
								this.defaultLayout = loadDefaultLayout(distRoot);
								const cs = await loadCharacterSprites(distRoot);
								if (cs && this.webview) {
									sendCharacterSpritesToWebview(this.webview, cs);
								}
								const ft = await loadFloorTiles(distRoot);
								if (ft && this.webview) {
									sendFloorTilesToWebview(this.webview, ft);
								}
								const wt = await loadWallTiles(distRoot);
								if (wt && this.webview) {
									sendWallTilesToWebview(this.webview, wt);
								}
							}
						} catch { /* ignore */ }
						if (this.webview) {
							sendLayout(this.context, this.webview, this.defaultLayout);
							this.startLayoutWatcher();
						}
					})();
				}
				sendExistingAgents(this.agents, this.context, this.webview);

				// Start OpenClaw session scanner (discovers background Claude Code sessions spawned by OpenClaw)
				if (!this.openClawScanTimer) {
					this.openClawScanTimer = startOpenClawScanner(
						this.nextAgentId, this.agents, this.knownOpenClawFiles,
						this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
						this.webview, this.persistAgents,
					);
				}

				// Start session staleness checker (auto-remove agents whose CC session has exited)
				this.ensureStalenessTimer();
			} else if (message.type === 'openSessionsFolder') {
				const projectDir = getProjectDirPath();
				if (projectDir && fs.existsSync(projectDir)) {
					vscode.env.openExternal(vscode.Uri.file(projectDir));
				}
			} else if (message.type === 'exportLayout') {
				const layout = readLayoutFromFile();
				if (!layout) {
					vscode.window.showWarningMessage('Pixel Agents: No saved layout to export.');
					return;
				}
				const uri = await vscode.window.showSaveDialog({
					filters: { 'JSON Files': ['json'] },
					defaultUri: vscode.Uri.file(path.join(os.homedir(), 'pixel-agents-layout.json')),
				});
				if (uri) {
					fs.writeFileSync(uri.fsPath, JSON.stringify(layout, null, 2), 'utf-8');
					vscode.window.showInformationMessage('Pixel Agents: Layout exported successfully.');
				}
			} else if (message.type === 'importLayout') {
				const uris = await vscode.window.showOpenDialog({
					filters: { 'JSON Files': ['json'] },
					canSelectMany: false,
				});
				if (!uris || uris.length === 0) return;
				try {
					const raw = fs.readFileSync(uris[0].fsPath, 'utf-8');
					const imported = JSON.parse(raw) as Record<string, unknown>;
					if (imported.version !== 1 || !Array.isArray(imported.tiles)) {
						vscode.window.showErrorMessage('Pixel Agents: Invalid layout file.');
						return;
					}
					this.layoutWatcher?.markOwnWrite();
					writeLayoutToFile(imported);
					this.webview?.postMessage({ type: 'layoutLoaded', layout: imported });
					vscode.window.showInformationMessage('Pixel Agents: Layout imported successfully.');
				} catch {
					vscode.window.showErrorMessage('Pixel Agents: Failed to read or parse layout file.');
				}
			}
		});

		vscode.window.onDidChangeActiveTerminal((terminal) => {
			this.activeAgentId.current = null;
			if (!terminal) return;
			for (const [id, agent] of this.agents) {
				if (agent.terminalRef && agent.terminalRef === terminal) {
					this.activeAgentId.current = id;
					webviewView.webview.postMessage({ type: 'agentSelected', id });
					break;
				}
			}
		});

		vscode.window.onDidCloseTerminal((closed) => {
			for (const [id, agent] of this.agents) {
				if (agent.terminalRef && agent.terminalRef === closed) {
					if (this.activeAgentId.current === id) {
						this.activeAgentId.current = null;
					}
					removeAgent(
						id, this.agents,
						this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
						this.jsonlPollTimers, this.persistAgents,
					);
					// Use broadcasting webview so pop-out also gets notified
					this.webview?.postMessage({ type: 'agentClosed', id });
				}
			}
		});
	}

	/** Refresh the webview(s): clean up all state, then re-assign HTML to trigger full re-init */
	refresh(): void {
		// Stop all per-agent file watchers and timers
		for (const [id, agent] of this.agents) {
			this.fileWatchers.get(id)?.close();
			this.fileWatchers.delete(id);
			const pt = this.pollingTimers.get(id);
			if (pt) clearInterval(pt);
			this.pollingTimers.delete(id);
			const jpt = this.jsonlPollTimers.get(id);
			if (jpt) clearInterval(jpt);
			this.jsonlPollTimers.delete(id);
			try { fs.unwatchFile(agent.jsonlFile); } catch { /* ignore */ }
		}

		// Stop project scan timer so ensureProjectScan re-runs
		if (this.projectScanTimer.current) {
			clearInterval(this.projectScanTimer.current);
			this.projectScanTimer.current = null;
		}

		// Stop OpenClaw scanner so it restarts on webviewReady
		if (this.openClawScanTimer) {
			clearInterval(this.openClawScanTimer);
			this.openClawScanTimer = null;
		}

		// Stop staleness timer
		if (this.stalenessTimer) {
			clearInterval(this.stalenessTimer);
			this.stalenessTimer = null;
		}

		// Clear in-memory state (will be rebuilt from persistence + live scan)
		this.agents.clear();
		this.knownJsonlFiles.clear();
		this.knownOpenClawFiles.clear();
		this.activeAgentId.current = null;

		// Re-assign HTML → webview reloads → sends webviewReady → full re-initialization
		if (this.webviewView) {
			this.webviewView.webview.html = getWebviewContent(this.webviewView.webview, this.extensionUri);
		}
	}

	/** Export current saved layout to webview-ui/public/assets/default-layout.json (dev utility) */
	exportDefaultLayout(): void {
		const layout = readLayoutFromFile();
		if (!layout) {
			vscode.window.showWarningMessage('Pixel Agents: No saved layout found.');
			return;
		}
		const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!workspaceRoot) {
			vscode.window.showErrorMessage('Pixel Agents: No workspace folder found.');
			return;
		}
		const targetPath = path.join(workspaceRoot, 'webview-ui', 'public', 'assets', 'default-layout.json');
		const json = JSON.stringify(layout, null, 2);
		fs.writeFileSync(targetPath, json, 'utf-8');
		vscode.window.showInformationMessage(`Pixel Agents: Default layout exported to ${targetPath}`);
	}

	private startLayoutWatcher(): void {
		if (this.layoutWatcher) return;
		this.layoutWatcher = watchLayoutFile((layout) => {
			console.log('[Pixel Agents] External layout change — pushing to webview');
			this.webview?.postMessage({ type: 'layoutLoaded', layout });
		});
	}

	/** Attach a pop-out WebviewPanel's webview so it receives the same messages */
	attachPopOutWebview(webview: vscode.Webview): void {
		this.popOutWebview = webview;

		// Handle the same message types from the pop-out panel
		const msgDisposable = webview.onDidReceiveMessage(async (message) => {
			// Re-use the same handler as the panel webview by forwarding
			if (message.type === 'openClaude') {
				await launchNewTerminal(
					this.nextAgentId, this.nextTerminalIndex,
					this.agents, this.activeAgentId, this.knownJsonlFiles,
					this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
					this.jsonlPollTimers, this.projectScanTimer,
					this.webview, this.persistAgents,
					message.folderPath as string | undefined,
				);
			} else if (message.type === 'focusAgent') {
				const agent = this.agents.get(message.id);
				if (agent?.terminalRef) agent.terminalRef.show();
			} else if (message.type === 'closeAgent') {
				const agent = this.agents.get(message.id);
				if (agent?.terminalRef) agent.terminalRef.dispose();
			} else if (message.type === 'saveAgentSeats') {
				this.context.workspaceState.update(WORKSPACE_KEY_AGENT_SEATS, message.seats);
			} else if (message.type === 'saveLayout') {
				this.layoutWatcher?.markOwnWrite();
				writeLayoutToFile(message.layout as Record<string, unknown>);
				// Sync to panel webview too
				this.webview?.postMessage({ type: 'layoutLoaded', layout: message.layout });
			} else if (message.type === 'setSoundEnabled') {
				this.context.globalState.update(GLOBAL_KEY_SOUND_ENABLED, message.enabled);
			} else if (message.type === 'webviewReady') {
				// Initialize the pop-out webview with current state
				this.initializeWebview(webview);
			}
		});
		this.popOutDisposables.push(msgDisposable);
	}

	/** Detach the pop-out webview on panel close */
	detachPopOutWebview(): void {
		this.popOutDisposables.forEach(d => d.dispose());
		this.popOutDisposables = [];
		this.popOutWebview = undefined;
	}

	/** Ensure the staleness timer is running (called from both panel and pop-out) */
	private ensureStalenessTimer(): void {
		if (!this.stalenessTimer) {
			this.stalenessTimer = setInterval(() => {
				this.checkStaleAgents();
			}, SESSION_STALE_CHECK_INTERVAL_MS);
		}
	}

	/** Initialize a webview with assets, layout, and existing agents */
	private initializeWebview(webview: vscode.Webview): void {
		// Make sure staleness timer runs even if only pop-out is used
		this.ensureStalenessTimer();
		const soundEnabled = this.context.globalState.get<boolean>(GLOBAL_KEY_SOUND_ENABLED, true);
		webview.postMessage({ type: 'settingsLoaded', soundEnabled });

		const wsFolders = vscode.workspace.workspaceFolders;
		if (wsFolders && wsFolders.length > 1) {
			webview.postMessage({
				type: 'workspaceFolders',
				folders: wsFolders.map(f => ({ name: f.name, path: f.uri.fsPath })),
			});
		}

		// Load and send assets
		(async () => {
			try {
				const extensionPath = this.extensionUri.fsPath;
				const bundledAssetsDir = path.join(extensionPath, 'dist', 'assets');
				let assetsRoot: string | null = null;
				if (fs.existsSync(bundledAssetsDir)) {
					assetsRoot = path.join(extensionPath, 'dist');
				} else {
					const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
					if (workspaceRoot) assetsRoot = workspaceRoot;
				}

				if (assetsRoot) {
					const charSprites = await loadCharacterSprites(assetsRoot);
					if (charSprites) sendCharacterSpritesToWebview(webview, charSprites);

					const floorTiles = await loadFloorTiles(assetsRoot);
					if (floorTiles) sendFloorTilesToWebview(webview, floorTiles);

					const wallTiles = await loadWallTiles(assetsRoot);
					if (wallTiles) sendWallTilesToWebview(webview, wallTiles);

					const assets = await loadFurnitureAssets(assetsRoot);
					if (assets) sendAssetsToWebview(webview, assets);
				}
			} catch (err) {
				console.error('[Extension] ❌ Error loading assets for pop-out:', err);
			}
			sendLayout(this.context, webview, this.defaultLayout);
		})();

		// Send existing agents
		sendExistingAgents(this.agents, this.context, webview);
	}

	/** Periodically check for agents whose JSONL has gone stale (CC session exited) */
	private checkStaleAgents(): void {
		const now = Date.now();
		const staleIds: number[] = [];

		for (const [id, agent] of this.agents) {
			// Skip OpenClaw agents — they have their own staleness logic in openclawScanner
			if (agent.source === 'openclaw') continue;

			// Skip agents WITH a terminal — onDidCloseTerminal handles their cleanup
			if (agent.terminalRef) continue;

			try {
				const stat = fs.statSync(agent.jsonlFile);
				const age = now - stat.mtimeMs;
				if (age > SESSION_STALE_TIMEOUT_MS && agent.activeToolIds.size === 0) {
					console.log(`[Pixel Agents] Agent ${id}: detached session stale (${Math.round(age / 1000)}s), will remove`);
					staleIds.push(id);
				}
			} catch {
				// File doesn't exist or stat error — remove the agent
				console.log(`[Pixel Agents] Agent ${id}: JSONL file gone, will remove`);
				staleIds.push(id);
			}
		}

		for (const id of staleIds) {
			removeAgent(
				id, this.agents,
				this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
				this.jsonlPollTimers, this.persistAgents,
			);
			this.webview?.postMessage({ type: 'agentClosed', id });
		}
	}

	dispose() {
		if (this.stalenessTimer) {
			clearInterval(this.stalenessTimer);
			this.stalenessTimer = null;
		}
		if (this.openClawScanTimer) {
			clearInterval(this.openClawScanTimer);
			this.openClawScanTimer = null;
		}
		this.layoutWatcher?.dispose();
		this.layoutWatcher = null;
		for (const id of [...this.agents.keys()]) {
			removeAgent(
				id, this.agents,
				this.fileWatchers, this.pollingTimers, this.waitingTimers, this.permissionTimers,
				this.jsonlPollTimers, this.persistAgents,
			);
		}
		if (this.projectScanTimer.current) {
			clearInterval(this.projectScanTimer.current);
			this.projectScanTimer.current = null;
		}
	}
}

export function getWebviewContent(webview: vscode.Webview, extensionUri: vscode.Uri): string {
	const distPath = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
	const indexPath = vscode.Uri.joinPath(distPath, 'index.html').fsPath;

	let html = fs.readFileSync(indexPath, 'utf-8');

	html = html.replace(/(href|src)="\.\/([^"]+)"/g, (_match, attr, filePath) => {
		const fileUri = vscode.Uri.joinPath(distPath, filePath);
		const webviewUri = webview.asWebviewUri(fileUri);
		return `${attr}="${webviewUri}"`;
	});

	return html;
}
