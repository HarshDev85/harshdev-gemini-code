# HarshDev Gemini Code

Discutez avec Gemini directement dans VS Code, joignez un fichier précis ou tout votre projet, et appliquez vos instructions personnelles.

## Fonctionnalités incluses
- **Clé API sécurisée** via `SecretStorage` de VS Code (stockée dans le trousseau de votre OS).
- **Suivi du quota journalier estimé** en bas du panneau (basé sur `usage` renvoyé par l’API Gemini et les budgets `geminiCode.dailyRequestQuota` / `geminiCode.dailyTokenQuota`, avec détection automatique des erreurs `429`).
- **Historique de conversations lié au projet** (`workspaceState`) permettant de revenir sur une discussion précédente.
- **Navigation et remplacement intelligent** : cliquez sur le nom du fichier ou sur **Sélectionner** dans une réponse pour ouvrir le fichier et présélectionner le bloc à remplacer, puis cliquez sur **Remplacer** pour appliquer le patch.
- **Contexte flexible** : fichier actif, fichier choisi, sélection de code, ou projet complet (en respectant `.gitignore`).
- **Instructions personnelles** : lit automatiquement `.geminicode/instructions.md` et vos instructions globales.

## Installation & Test local

```bash
npm install
npm run build
```

Ouvrez ce dossier dans VS Code puis appuyez sur **F5** pour tester dans une fenêtre « Extension Development Host ».

## Générer et installer le fichier .vsix

```bash
npx @vscode/vsce package
code --install-extension harshdev-gemini-code-1.0.0.vsix
```
