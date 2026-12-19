import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';

export const SECRET_KEY_NAME = 'geminiCode.apiKey';

export function activate(context: vscode.ExtensionContext) {
  const provider = new ChatViewProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.openChat', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.geminiCodeSidebar');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.setApiKey', async () => {
      const value = await vscode.window.showInputBox({
        prompt: "Entrez votre clé API Gemini (stockée localement dans SecretStorage).",
        password: true,
        ignoreFocusOut: true,
        placeHolder: 'AIza...',
      });
      if (!value || !value.trim()) {
        return;
      }
      await context.secrets.store(SECRET_KEY_NAME, value.trim());
      vscode.window.showInformationMessage(
        "Clé API Gemini enregistrée dans le trousseau sécurisé VS Code."
      );
      await provider.syncState();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.clearApiKey', async () => {
      await context.secrets.delete(SECRET_KEY_NAME);
      vscode.window.showInformationMessage(
        "Clé API Gemini supprimée."
      );
      await provider.syncState();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.attachActiveFile', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.geminiCodeSidebar');
      await provider.attachActiveFile();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.attachSelection', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.geminiCodeSidebar');
      await provider.attachSelection();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.attachWorkspace', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.geminiCodeSidebar');
      await provider.attachWorkspace();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.attachFileFromExplorer', async (uri?: vscode.Uri) => {
      await vscode.commands.executeCommand('workbench.view.extension.geminiCodeSidebar');
      if (uri) {
        await provider.attachUri(uri);
      } else {
        await provider.pickAndAttachFile();
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.openInstructions', async () => {
      await provider.openOrCreateInstructions();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('geminiCode.newChat', async () => {
      await provider.startNewConversation();
    })
  );

  const statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.text = '$(sparkle) HarshDev';
  statusItem.tooltip = "HarshDev Gemini Code";
  statusItem.command = 'geminiCode.openChat';
  statusItem.show();
  context.subscriptions.push(statusItem);

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async () => {
      await provider.syncState();
    })
  );
}

export function deactivate() {}
