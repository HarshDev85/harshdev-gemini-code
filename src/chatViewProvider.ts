import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { SECRET_KEY_NAME } from './extension';
import {
  type Attachment,
  buildWorkspaceAttachment,
  estimateTokens,
  getConfig,
  getWorkspaceRoot,
  openOrCreateInstructions,
  readInstructionsFile,
  readTextFileSafely,
  resolveWorkspaceFile,
  isWorkspaceFile,
  toRelativePath,
} from './contextManager';
import { type ChatTurn, runGeminiTurn } from './geminiService';

interface StoredMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: string[];
  error?: boolean;
}

interface StoredConversation {
  id: string;
  title: string;
  updatedAt: string;
  messages: StoredMessage[];
}

interface DailyQuotaState {
  date: string;
  requestsUsed: number;
  tokensUsed: number;
  rateLimited: boolean;
}

function getTodayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function createEmptyConversation(): StoredConversation {
  return {
    id: 'conv-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    title: "Nouvelle conversation",
    updatedAt: new Date().toISOString(),
    messages: [],
  };
}

function findMatchingRange(doc: vscode.TextDocument, searchCode: string): vscode.Range | null {
  const fullText = doc.getText();
  if (!searchCode || !searchCode.trim()) return null;

  const exactIdx = fullText.indexOf(searchCode);
  if (exactIdx !== -1) {
    return new vscode.Range(
      doc.positionAt(exactIdx),
      doc.positionAt(exactIdx + searchCode.length)
    );
  }

  const trimmed = searchCode.trim();
  const trimIdx = fullText.indexOf(trimmed);
  if (trimIdx !== -1) {
    return new vscode.Range(
      doc.positionAt(trimIdx),
      doc.positionAt(trimIdx + trimmed.length)
    );
  }

  const targetLines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (targetLines.length > 0) {
    for (let i = 0; i <= doc.lineCount - targetLines.length; i++) {
      let ok = true;
      for (let j = 0; j < targetLines.length; j++) {
        if (doc.lineAt(i + j).text.trim() !== targetLines[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const endLine = i + targetLines.length - 1;
        return new vscode.Range(
          new vscode.Position(i, 0),
          doc.lineAt(endLine).range.end
        );
      }
    }
  }

  return null;
}

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'geminiCode.chatView';

  private view?: vscode.WebviewView;
  private conversations: StoredConversation[] = [];
  private activeConversationId = '';
  private attachments: Attachment[] = [];
  private abortController?: AbortController;

  constructor(private readonly context: vscode.ExtensionContext) {
    const saved = context.workspaceState.get<StoredConversation[]>('geminiCode.conversations', []);
    if (saved.length > 0) {
      this.conversations = saved;
      this.activeConversationId = saved[0].id;
    } else {
      const fresh = createEmptyConversation();
      this.conversations = [fresh];
      this.activeConversationId = fresh.id;
    }
  }

  private getActiveConversation(): StoredConversation {
    let conv = this.conversations.find((c) => c.id === this.activeConversationId);
    if (!conv) {
      conv = this.conversations[0] ?? createEmptyConversation();
      if (this.conversations.length === 0) {
        this.conversations = [conv];
      }
      this.activeConversationId = conv.id;
    }
    return conv;
  }

  private async persistConversations(): Promise<void> {
    this.conversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    await this.context.workspaceState.update(
      'geminiCode.conversations',
      this.conversations.slice(0, 30)
    );
  }

  private getQuotaState(): DailyQuotaState {
    const today = getTodayKey();
    const raw = this.context.globalState.get<DailyQuotaState>('geminiCode.dailyQuota');
    if (raw && raw.date === today) {
      return raw;
    }
    return { date: today, requestsUsed: 0, tokensUsed: 0, rateLimited: false };
  }

  private async recordQuotaUsage(tokensUsed: number, rateLimited: boolean): Promise<void> {
    const current = this.getQuotaState();
    const next: DailyQuotaState = {
      date: current.date,
      requestsUsed: current.requestsUsed + (rateLimited ? 0 : 1),
      tokensUsed: current.tokensUsed + tokensUsed,
      rateLimited: current.rateLimited || rateLimited,
    };
    await this.context.globalState.update('geminiCode.dailyQuota', next);
  }

  public resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.type) {
        case 'ready':
          await this.syncState();
          break;
        case 'sendMessage':
          await this.handleSend(String(msg.text ?? ''), String(msg.model ?? ''));
          break;
        case 'stopStream':
          this.abortController?.abort();
          break;
        case 'attachActiveFile':
          await this.attachActiveFile();
          break;
        case 'attachFile':
          await this.pickAndAttachFile();
          break;
        case 'attachSelection':
          await this.attachSelection();
          break;
        case 'attachWorkspace':
          await this.attachWorkspace();
          break;
        case 'removeAttachment':
          this.attachments = this.attachments.filter((a) => a.id !== msg.id);
          await this.syncState();
          break;
        case 'openInstructions':
          await this.openOrCreateInstructions();
          break;
        case 'setApiKey':
          await vscode.commands.executeCommand('geminiCode.setApiKey');
          break;
        case 'newChat':
          await this.startNewConversation();
          break;
        case 'selectConversation':
          this.activeConversationId = String(msg.id ?? '');
          await this.syncState();
          break;
        case 'deleteConversation':
          this.conversations = this.conversations.filter((c) => c.id !== msg.id);
          if (this.conversations.length === 0) {
            const fresh = createEmptyConversation();
            this.conversations = [fresh];
            this.activeConversationId = fresh.id;
          } else if (this.activeConversationId === msg.id) {
            this.activeConversationId = this.conversations[0].id;
          }
          await this.persistConversations();
          await this.syncState();
          break;
        case 'exportHistory':
          await this.exportHistory();
          break;
        case 'changeModel':
          await getConfig().update('model', String(msg.model), vscode.ConfigurationTarget.Global);
          await this.syncState();
          break;
        case 'copyCode':
          await vscode.env.clipboard.writeText(String(msg.code ?? ''));
          vscode.window.showInformationMessage("Code copié.");
          break;
        case 'openAndSelect':
          await this.openAndSelectFile(String(msg.filePath ?? ''), String(msg.searchCode ?? ''));
          break;
        case 'insertCode':
          await this.insertOrReplaceCode(
            String(msg.filePath ?? ''),
            String(msg.searchCode ?? ''),
            String(msg.code ?? '')
          );
          break;
      }
    });
  }

  public async openOrCreateInstructions(): Promise<void> {
    await openOrCreateInstructions();
    await this.syncState();
  }

  public async startNewConversation(): Promise<void> {
    const emptyExisting = this.conversations.find((c) => c.messages.length === 0);
    if (emptyExisting) {
      this.activeConversationId = emptyExisting.id;
    } else {
      const fresh = createEmptyConversation();
      this.conversations.unshift(fresh);
      this.activeConversationId = fresh.id;
    }
    this.attachments = [];
    await this.persistConversations();
    await this.syncState();
  }

  public async attachActiveFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage("Aucun fichier actif ouvert.");
      return;
    }
    await this.attachUri(editor.document.uri);
  }

  public async attachUri(uri: vscode.Uri): Promise<void> {
    const maxKb = getConfig().get<number>('maxFileSizeKb', 120);
    const content = await readTextFileSafely(uri, maxKb);
    if (content === null) {
      vscode.window.showWarningMessage(
        "Fichier binaire ou trop volumineux."
      );
      return;
    }
    const rel = toRelativePath(uri);
    const id = 'file:' + rel;
    this.attachments = this.attachments.filter((a) => a.id !== id);
    this.attachments.push({ id, kind: 'file', path: rel, label: rel, content });
    await this.syncState();
  }

  public async pickAndAttachFile(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: "Joindre au chat Gemini",
    });
    if (!uris) return;
    for (const uri of uris) {
      await this.attachUri(uri);
    }
  }

  public async attachSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      vscode.window.showInformationMessage("Sélectionnez d’abord un bloc de code.");
      return;
    }
    const rel = toRelativePath(editor.document.uri);
    const startLine = editor.selection.start.line + 1;
    const endLine = editor.selection.end.line + 1;
    const content = editor.document.getText(editor.selection);
    const id = `sel:${rel}:${startLine}-${endLine}`;
    this.attachments = this.attachments.filter((a) => a.id !== id);
    this.attachments.push({
      id,
      kind: 'selection',
      path: `${rel}:L${startLine}-L${endLine}`,
      label: `${rel} (L${startLine}-${endLine})`,
      content,
    });
    await this.syncState();
  }

  public async attachWorkspace(): Promise<void> {
    const att = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Scan des fichiers du projet…" },
      () => buildWorkspaceAttachment()
    );
    if (!att) {
      vscode.window.showWarningMessage("Aucun fichier texte compatible trouvé.");
      return;
    }
    this.attachments = this.attachments.filter((a) => a.kind !== 'workspace');
    this.attachments.push(att);
    await this.syncState();
  }

  private async openTargetDocument(filePath: string): Promise<vscode.TextEditor | null> {
    if (!filePath) {
      const active = vscode.window.activeTextEditor;
      if (active && isWorkspaceFile(active.document.uri)) return active;
      vscode.window.showWarningMessage("Ouvrez un fichier appartenant au workspace.");
      return null;
    }

    const uri = resolveWorkspaceFile(filePath);
    if (!uri) {
      vscode.window.showWarningMessage("Chemin refusé : la cible doit être située dans le workspace.");
      return null;
    }

    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      return vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    } catch {
      vscode.window.showWarningMessage("Fichier introuvable : " + filePath);
      return null;
    }
  }

  private async openAndSelectFile(filePath: string, searchCode: string): Promise<void> {
    const editor = await this.openTargetDocument(filePath);
    if (!editor) return;
    const range = findMatchingRange(editor.document, searchCode);
    if (range) {
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    }
  }

  private async insertOrReplaceCode(filePath: string, searchCode: string, code: string): Promise<void> {
    const editor = filePath
      ? await this.openTargetDocument(filePath)
      : vscode.window.activeTextEditor ?? null;

    if (!editor) {
      vscode.window.showInformationMessage("Ouvrez un éditeur pour insérer le code.");
      return;
    }

    const matchedRange = searchCode ? findMatchingRange(editor.document, searchCode) : null;
    if (matchedRange) {
      editor.selection = new vscode.Selection(matchedRange.start, matchedRange.end);
      editor.revealRange(matchedRange, vscode.TextEditorRevealType.InCenter);
      await editor.edit((editBuilder) => editBuilder.replace(matchedRange, code));
      return;
    }

    await editor.edit((editBuilder) => {
      if (!editor.selection.isEmpty) {
        editBuilder.replace(editor.selection, code);
      } else {
        editBuilder.insert(editor.selection.active, code);
      }
    });
  }

  private async exportHistory(): Promise<void> {
    const conv = this.getActiveConversation();
    const md = conv.messages
      .map((m) => `## ${m.role === 'user' ? 'Utilisateur' : 'Gemini'}\n\n${m.content}`)
      .join('\n\n---\n\n');
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc);
  }

  private async handleSend(text: string, requestedModel: string): Promise<void> {
    if (!text.trim()) return;
    const apiKey = await this.context.secrets.get(SECRET_KEY_NAME);
    if (!apiKey) {
      await vscode.commands.executeCommand('geminiCode.setApiKey');
      return;
    }

    const cfg = getConfig();
    const model = requestedModel || cfg.get<string>('model', "gemini-helium");
    const thinkingLevel = cfg.get<string>('thinkingLevel', "medium");
    const streaming = cfg.get<boolean>('streaming', true);
    const globalInstructions = cfg.get<string>('globalInstructions', '');
    const autoIncludeActive = cfg.get<boolean>('autoIncludeActiveFile', false);

    let activeAttachments = [...this.attachments];
    if (activeAttachments.length === 0 && autoIncludeActive && vscode.window.activeTextEditor) {
      const uri = vscode.window.activeTextEditor.document.uri;
      const content = await readTextFileSafely(uri, cfg.get<number>('maxFileSizeKb', 120));
      if (content !== null) {
        const rel = toRelativePath(uri);
        activeAttachments = [{ id: 'auto:' + rel, kind: 'file', path: rel, label: rel, content }];
      }
    }

    const projInstructions = await readInstructionsFile();
    const formattingRules = [
      'Quand tu modifies un fichier existant, indique son chemin dans l’en-tête du bloc de code avec file=chemin/relatif et utilise le format exact :',
      '```typescript file=chemin/du/fichier.ts',
      '<<<<<<< SEARCH',
      'ancien code exact',
      '=======',
      'nouveau code',
      '>>>>>>> REPLACE',
      '```',
    ].join('\n');

    const systemInstruction = [
      globalInstructions.trim(),
      formattingRules,
      projInstructions.content ? `Instructions personnelles du projet (${projInstructions.path}) :\n${projInstructions.content}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const conv = this.getActiveConversation();
    if (conv.messages.length === 0) {
      conv.title = text.replace(/\s+/g, ' ').trim().slice(0, 48);
    }
    conv.updatedAt = new Date().toISOString();
    conv.messages.push({
      role: 'user',
      content: text,
      attachments: activeAttachments.map((a) => a.label),
    });

    await this.persistConversations();
    await this.syncState();
    this.view?.webview.postMessage({ type: 'streamStart' });

    const turns: ChatTurn[] = conv.messages
      .filter((m) => !m.error)
      .map((m) => ({ role: m.role, content: m.content }));

    this.abortController = new AbortController();

    try {
      const result = await runGeminiTurn({
        apiKey,
        model,
        thinkingLevel,
        streaming,
        systemInstruction,
        messages: turns,
        attachments: activeAttachments.map((a) => ({
          path: a.path,
          label: a.label,
          content: a.content,
        })),
        signal: this.abortController.signal,
        onDelta: (chunk) => {
          this.view?.webview.postMessage({ type: 'streamDelta', text: chunk });
        },
      });
      await this.recordQuotaUsage(result.usage.totalTokens, false);
      conv.messages.push({ role: 'assistant', content: result.text || '(Réponse vide)' });
      conv.updatedAt = new Date().toISOString();
    } catch (err) {
      if (this.abortController?.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isRateLimit = message.includes('429') || message.includes('RESOURCE_EXHAUSTED');
      if (isRateLimit) {
        await this.recordQuotaUsage(0, true);
      }
      conv.messages.push({
        role: 'assistant',
        content: `Erreur API Gemini : ${message}`,
        error: true,
      });
    } finally {
      this.abortController = undefined;
      await this.persistConversations();
      this.view?.webview.postMessage({ type: 'streamEnd' });
      await this.syncState();
    }
  }

  public async syncState(): Promise<void> {
    if (!this.view) return;
    const cfg = getConfig();
    const hasApiKey = Boolean(await this.context.secrets.get(SECRET_KEY_NAME));
    const instructions = await readInstructionsFile();
    const conv = this.getActiveConversation();
    const quota = this.getQuotaState();
    const totalChars =
      this.attachments.reduce((acc, a) => acc + a.content.length, 0) +
      instructions.content.length;

    this.view.webview.postMessage({
      type: 'state',
      messages: conv.messages,
      conversations: this.conversations.map((c) => ({
        id: c.id,
        title: c.title,
        updatedAt: c.updatedAt,
        messageCount: c.messages.length,
      })),
      activeConversationId: conv.id,
      attachments: this.attachments.map((a) => ({ id: a.id, label: a.label, path: a.path })),
      hasApiKey,
      hasInstructionsFile: instructions.exists,
      instructionsPath: instructions.path,
      model: cfg.get<string>('model', "gemini-helium"),
      totalTokensEstimate: estimateTokens('x'.repeat(totalChars)),
      quota: {
        requestsUsed: quota.requestsUsed,
        requestsLimit: cfg.get<number>('dailyRequestQuota', 500),
        tokensUsed: quota.tokensUsed,
        tokensLimit: cfg.get<number>('dailyTokenQuota', 1000000),
        rateLimited: quota.rateLimited,
      },
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.css'));
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.js'));

    const escapeHtml = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body>
  <div class="topbar">
    <span class="topbar-title">${escapeHtml("HarshDev Gemini Code")}</span>
    <div class="topbar-actions">
      <button id="btn-history" class="icon-btn" title="Historique du projet">Historique (0)</button>
      <button id="btn-instructions" class="icon-btn" title="Instructions du projet">Règles</button>
      <button id="btn-export" class="icon-btn" title="Exporter Markdown">Export</button>
      <button id="btn-new-chat" class="icon-btn" title="Nouvelle conversation">+</button>
    </div>
  </div>

  <div id="history-panel" class="history-panel hidden">
    <div class="history-header">
      <span>Historique du projet</span>
      <button id="btn-history-close" class="icon-btn">×</button>
    </div>
    <div id="history-list"></div>
  </div>

  <div id="api-banner" class="status-banner warn hidden">
    <span>Clé API Gemini non configurée</span>
    <button id="btn-set-key" class="code-btn">Configurer</button>
  </div>

  <div id="messages" class="messages"></div>

  <div class="composer">
    <div class="attach-toolbar">
      <button id="btn-active-file" class="tool-btn">+ Fichier actif</button>
      <button id="btn-pick-file" class="tool-btn">+ Fichier…</button>
      <button id="btn-selection" class="tool-btn">+ Sélection</button>
      <button id="btn-workspace" class="tool-btn">+ Tout le projet</button>
    </div>
    <div id="attachments" class="attachments-list"></div>
    <textarea id="prompt" placeholder="Posez votre question à Gemini… (Entrée pour envoyer)"></textarea>
    <div class="composer-footer">
      <select id="model-select">
        <option value="gemini-helium">gemini-helium</option>
        <option value="gemini-3.5-flash-lite">gemini-3.5-flash-lite</option>
        <option value="gemini-4-hydrogen">gemini-4-hydrogen</option>
        <option value="gemini-4-neon">gemini-4-neon</option>
        <option value="gemini-4-carbon">gemini-4-carbon</option>
      </select>
      <div class="composer-actions">
        <button id="stop-btn" class="code-btn hidden">Stop</button>
        <button id="send-btn" class="send-btn">Envoyer</button>
      </div>
    </div>
    <div class="meta-line">
      <span id="instructions-status"></span>
      <span id="token-count">0 tok</span>
    </div>
    <div class="quota-box">
      <div class="quota-row">
        <span id="quota-req"></span>
        <span id="quota-tok"></span>
      </div>
      <progress id="quota-fill" class="quota-progress" max="100" value="100"></progress>
    </div>
  </div>

  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}
