import * as vscode from 'vscode';
import { PixelAgentsViewProvider, getWebviewContent } from './PixelAgentsViewProvider.js';
import { VIEW_ID, COMMAND_SHOW_PANEL, COMMAND_EXPORT_DEFAULT_LAYOUT, COMMAND_POP_OUT, COMMAND_REFRESH } from './constants.js';

let providerInstance: PixelAgentsViewProvider | undefined;
let popOutPanel: vscode.WebviewPanel | undefined;

export function activate(context: vscode.ExtensionContext) {
	const provider = new PixelAgentsViewProvider(context);
	providerInstance = provider;

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VIEW_ID, provider)
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMAND_SHOW_PANEL, () => {
			vscode.commands.executeCommand(`${VIEW_ID}.focus`);
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMAND_EXPORT_DEFAULT_LAYOUT, () => {
			provider.exportDefaultLayout();
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMAND_REFRESH, () => {
			provider.refresh();
			if (popOutPanel) {
				popOutPanel.webview.html = getWebviewContent(popOutPanel.webview, context.extensionUri);
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(COMMAND_POP_OUT, () => {
			if (popOutPanel) {
				popOutPanel.reveal();
				return;
			}

			popOutPanel = vscode.window.createWebviewPanel(
				'pixel-agents.popOutView',
				'Pixel Agents',
				vscode.ViewColumn.Two,
				{ enableScripts: true, retainContextWhenHidden: true },
			);

			popOutPanel.webview.html = getWebviewContent(popOutPanel.webview, context.extensionUri);

			// Bridge messages between pop-out panel and the provider
			provider.attachPopOutWebview(popOutPanel.webview);

			popOutPanel.onDidDispose(() => {
				provider.detachPopOutWebview();
				popOutPanel = undefined;
			});
		})
	);
}

export function deactivate() {
	providerInstance?.dispose();
	popOutPanel?.dispose();
}
