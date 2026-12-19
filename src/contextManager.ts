import * as vscode from 'vscode';
import * as path from 'path';

export interface Attachment {
  id: string;
  kind: 'file' | 'workspace' | 'selection';
  path: string;
  label: string;
  content: string;
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.svgz',
  '.pdf', '.zip', '.tar', '.gz', '.7z', '.woff', '.woff2',
  '.ttf', '.eot', '.mp3', '.mp4', '.mov', '.avi', '.wasm',
  '.exe', '.dll', '.so', '.dylib', '.class', '.jar',
]);

export function getConfig() {
  return vscode.workspace.getConfiguration('geminiCode');
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.round(text.length / 4));
}

export function getWorkspaceRoot(): vscode.Uri | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

export function toRelativePath(uri: vscode.Uri): string {
  const root = getWorkspaceRoot();
  if (!root) return path.basename(uri.fsPath);
  return path.relative(root.fsPath, uri.fsPath).replace(/\\/g, '/');
}

export function resolveWorkspaceFile(filePath: string): vscode.Uri | null {
  const root = getWorkspaceRoot();
  if (!root || !filePath.trim()) return null;

  const clean = filePath.trim().replace(/^\.\//, '').replace(/[\\/]+/g, path.sep);
  if (path.isAbsolute(clean) || clean.split(path.sep).includes('..')) return null;

  const resolved = path.resolve(root.fsPath, clean);
  const relative = path.relative(root.fsPath, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;

  return vscode.Uri.file(resolved);
}

export function isWorkspaceFile(uri: vscode.Uri): boolean {
  const root = getWorkspaceRoot();
  if (!root) return false;

  const relative = path.relative(root.fsPath, uri.fsPath);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function isBinaryFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export async function readTextFileSafely(uri: vscode.Uri, maxKb: number): Promise<string | null> {
  if (isBinaryFile(uri.fsPath)) return null;
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > maxKb * 1024) return null;
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString('utf8');
  } catch {
    return null;
  }
}

export async function readInstructionsFile(): Promise<{ exists: boolean; path: string; content: string }> {
  const cfg = getConfig();
  const relPath = cfg.get<string>('instructionsFile', ".geminicode/instructions.md");
  const root = getWorkspaceRoot();
  if (!root) {
    return { exists: false, path: relPath, content: '' };
  }
  const target = vscode.Uri.joinPath(root, relPath);
  try {
    const bytes = await vscode.workspace.fs.readFile(target);
    return { exists: true, path: relPath, content: Buffer.from(bytes).toString('utf8').trim() };
  } catch {
    return { exists: false, path: relPath, content: '' };
  }
}

export async function openOrCreateInstructions(): Promise<void> {
  const root = getWorkspaceRoot();
  if (!root) {
    vscode.window.showWarningMessage(
      "Ouvrez d’abord un dossier de projet dans VS Code."
    );
    return;
  }
  const cfg = getConfig();
  const relPath = cfg.get<string>('instructionsFile', ".geminicode/instructions.md");
  const target = vscode.Uri.joinPath(root, relPath);
  const parent = vscode.Uri.file(path.dirname(target.fsPath));
  await vscode.workspace.fs.createDirectory(parent);

  try {
    await vscode.workspace.fs.stat(target);
  } catch {
    const template = "# Instructions du projet\n\n## Contexte technique\n- Stack principale : TypeScript strict, React 19, Vite, Tailwind CSS.\n- Privilégie les composants fonctionnels, les hooks typés et des fonctions pures.\n\n## Conventions de code\n- Utilise des noms explicites en anglais pour les symboles et types.\n- Évite `any` et préfère les unions discriminées ou les types explicites.\n- Garde les fonctions courtes et gère proprement les erreurs et états vides.\n\n## Style de réponse\n- Réponds toujours en français de façon directe et structurée.\n- Quand tu modifies un fichier existant, indique clairement les lignes ou fonctions concernées.\n- Signale les impacts potentiels sur la performance ou la sécurité si pertinent.";
    await vscode.workspace.fs.writeFile(target, Buffer.from(template, 'utf8'));
  }

  const doc = await vscode.workspace.openTextDocument(target);
  await vscode.window.showTextDocument(doc);
}

async function loadGitignorePatterns(root: vscode.Uri): Promise<string[]> {
  try {
    const gi = vscode.Uri.joinPath(root, '.gitignore');
    const bytes = await vscode.workspace.fs.readFile(gi);
    return Buffer.from(bytes)
      .toString('utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'))
      .map((l) => l.replace(/^\/+/, '').replace(/\/+$/, ''));
  } catch {
    return [];
  }
}

export async function buildWorkspaceAttachment(): Promise<Attachment | null> {
  const root = getWorkspaceRoot();
  if (!root) return null;

  const cfg = getConfig();
  const maxFiles = cfg.get<number>('maxFiles', 40);
  const maxKb = cfg.get<number>('maxFileSizeKb', 120);
  const maxTotalChars = cfg.get<number>('maxTotalChars', 180000);
  const respectGitignore = cfg.get<boolean>('respectGitignore', true);
  const excluded = cfg.get<string[]>('excludedPatterns', ["node_modules",".git","dist","build","out",".next",".nuxt","coverage","__pycache__",".venv","package-lock.json","yarn.lock","pnpm-lock.yaml"]);

  const extraIgnores = respectGitignore ? await loadGitignorePatterns(root) : [];
  const allExcludes = Array.from(new Set([...excluded, ...extraIgnores]));
  const excludeGlob = allExcludes.length > 0 ? '**/{' + allExcludes.join(',') + '}/**' : undefined;

  const uris = await vscode.workspace.findFiles('**/*', excludeGlob, maxFiles * 2);
  const sorted = uris.sort((a, b) => toRelativePath(a).localeCompare(toRelativePath(b)));

  const collected: Array<{ rel: string; content: string }> = [];
  let totalChars = 0;

  for (const uri of sorted) {
    if (collected.length >= maxFiles || totalChars >= maxTotalChars) break;
    const rel = toRelativePath(uri);
    if (allExcludes.some((p) => rel === p || rel.startsWith(p + '/') || rel.includes('/' + p + '/'))) {
      continue;
    }
    const content = await readTextFileSafely(uri, maxKb);
    if (content === null) continue;
    const remaining = maxTotalChars - totalChars;
    const slice = content.length > remaining ? content.slice(0, remaining) + '\n...[tronqué]' : content;
    collected.push({ rel, content: slice });
    totalChars += slice.length;
  }

  if (collected.length === 0) return null;

  const tree = collected.map((f) => `- ${f.rel}`).join('\n');
  const body = collected
    .map((f) => `--- FILE: ${f.rel} ---\n${f.content}`)
    .join('\n\n');

  return {
    id: 'workspace-full',
    kind: 'workspace',
    path: root.fsPath,
    label: `Projet complet (${collected.length} fichiers)`,
    content: `Arborescence :\n${tree}\n\n${body}`,
  };
}
