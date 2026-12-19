# Agent Instructions

## Project overview

- VS Code extension written in strict TypeScript, bundled with esbuild.
- The entry point registers commands and a webview sidebar; the webview is implemented with plain HTML, CSS, and JavaScript.
- See [README.md](README.md) for installation and local development instructions.
- Project-specific conventions are in [.geminicode/instructions.md](.geminicode/instructions.md).

## Essential commands

- Install dependencies: `npm install`
- Run strict type checking: `npm run check-types`
- Build the extension: `npm run build`
- Watch bundle output: `npm run watch`
- Package the VSIX: `npm run package`
- Run the extension in VS Code: press `F5` to launch an Extension Development Host.

## Architecture

- `src/extension.ts`: activation, commands, status bar, SecretStorage integration, and subscriptions.
- `src/chatViewProvider.ts`: webview lifecycle, conversation state, attachments, streaming UI messages, and file patch operations.
- `src/contextManager.ts`: workspace discovery, attachment limits, instructions, and workspace-path validation.
- `src/geminiService.ts`: Gemini API interactions, prompts, streaming, and usage extraction.
- `media/chat.js`: webview behavior and message rendering.
- `media/chat.css`: webview styling.
- `dist/extension.js`: generated bundle; rebuild it after source changes rather than editing it manually.

## Change conventions

- Keep changes focused and preserve the existing CommonJS/esbuild architecture.
- Use strict TypeScript types; avoid introducing `any`.
- Preserve the French user-facing wording unless the requested change explicitly defines another language.
- Update the VS Code contribution metadata in `package.json` when adding commands or settings.
- Validate changes with `npm run check-types` and `npm run build` before finishing.

## Security and data handling

- Gemini API keys belong only in VS Code `SecretStorage`; never add them to source, settings, logs, or persisted conversations.
- Workspace state is persisted through `workspaceState`; daily quota data is global state.
- Before opening or replacing a file, resolve and validate the path through `resolveWorkspaceFile` or `isWorkspaceFile`.
- Never bypass workspace-boundary checks or introduce fallback fuzzy matching for generated file paths.
- Respect attachment limits and ignored project patterns in `contextManager.ts`.
