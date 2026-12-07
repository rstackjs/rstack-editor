# Rstack for VS Code

One extension for the entire [Rstack](https://rstack.rs) toolchain: [Rslint](https://rslint.rs) linting, [Rstest](https://rstest.rs) testing, and `rs fmt` formatting via [rstack-cli](https://github.com/rstackjs/rstack-cli). It replaces the standalone `rstack.rslint` and `rstack.rstest` extensions.

No tool binaries are bundled — `@rslint/core`, `@rstest/core`, and `rstack` are resolved directly from **your project's `node_modules`**, so the editor always runs the exact same versions as your CLI.

## Features

- **Linting (Rslint)** — Real-time diagnostics, quick fixes, and auto-fix on save for JavaScript and TypeScript via Rslint's language server. Works with native `rslint.config.*`, `rstack.config.*` (`define.lint()`), and ESLint plugins (including type-aware rules). Includes clickable rule documentation links in diagnostics and inline `rslint-disable` / `eslint-disable` comments.
- **Testing (Rstest)** — Native Test Explorer integration for `rstest.config.*` and `rstack.config.*` (`define.test()`). Run, debug, watch (continuous run), and collect code coverage for individual tests, suites, or files; keep the test tree in sync as files change; inspect failure diagnostics inline, update snapshots in one click, copy error output, or run tests directly in the integrated terminal.
- **Formatting (`rs fmt`)** — Project-local document formatting via `rs fmt`'s language server (one server per workspace folder) for JavaScript, TypeScript, JSON, CSS, HTML, Markdown, YAML, and other supported formats, driven by `define.fmt()` in your folder's root `rstack.config.*`.
- **Unified status bar** — A single `Rstack` status bar item shows the live state of every tool, surfaces version mismatches or setup issues with actionable notices, and gives one-click access to tool logs and restarts.

## Installation

- **VS Code**: install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=rstack.rstack)
- **Cursor, Trae, VSCodium, and other VS Code forks**: install from the [Open VSX Registry](https://open-vsx.org/extension/rstack/rstack)

Or search for `rstack.rstack` in your editor's Extensions view.

## Requirements

- **VS Code**: `>=1.97.0`
- **Node.js**: `22.18–22.x` or `24.3+` (`^22.18.0 || >=24.3.0`) — resolved automatically from `PATH` (falling back to your interactive shell on macOS/Linux), or overridden via `rstack.nodeExecutable`.
- **Project packages**: resolved from physical `node_modules` and checked at runtime (mismatches appear as a `version mismatch` warning in the status bar):

| Package        | Required   |
| -------------- | ---------- |
| `@rslint/core` | `>=0.8.0`  |
| `@rstest/core` | `>=0.12.0` |
| `rstack`       | `>=0.7.6`  |

**Limitations:**

- Yarn Plug'n'Play layouts are not supported because tools resolve from physical `node_modules`.
- In **Restricted Mode** (untrusted workspaces) and **virtual workspaces**, only the status bar item is shown — no project code is loaded and no tool process is spawned.

## Workspace detection

The extension activates on startup and decides **per workspace folder** which tools to run:

| Tool | Triggered when the folder contains |
| --- | --- |
| **Rslint** | `rslint.config.{js,mjs,ts,mts}` anywhere in the folder, `rstack.config.{ts,js,mts,mjs}` at the folder root, or an ancestor `rslint.config.*` above the folder (when `@rslint/core` is installed for the folder) |
| **Rstest** | `rstest.config.{mjs,ts,js,cjs,mts,cts}` (configurable) or `rstack.config.{ts,js,mts,mjs}` |
| **`rs fmt`** | `rstack.config.{ts,js,mts,mjs}` or `node_modules/.bin/rs` (`node_modules/.bin/rstack`) |

**Per-file config resolution (Rslint):** Each file is linted with the nearest config on its own path — first an `rslint.config.*` in its directory or an ancestor up to the folder root, then the folder root's `rstack.config.*`, then the nearest `rslint.config.*` above the folder. Files not covered by any config are not linted, matching the `rslint` CLI. Deprecated `rslint.json` / `rslint.jsonc` configs are **not** detected — migrate them with `rslint --init`.

**Live updates and recovery:** Config files and lockfiles (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`) are watched automatically so changes take effect without reloading VS Code. When dependencies are missing at startup (for example, after a fresh clone before installing packages), failed tools also retry periodically in the background. To force a fresh re-resolution and restart immediately — such as after a reinstall that left the lockfile untouched — run **Rstack: Relaunch Extension** from the Command Palette or the status bar hover, or rebuild a single tool with **Rstack: Restart Rslint** / **Restart Rstest** / **Restart rs fmt**.

## Setup guides

### Auto-fix on save (Rslint)

To automatically fix lint issues on save, add this to your VS Code settings (`.vscode/settings.json`):

```json
{
  "editor.codeActionsOnSave": {
    "source.fixAll.rslint": "explicit"
  }
}
```

- `"explicit"` — fix on manual save only (`Ctrl+S` / `Cmd+S`) — **recommended**
- `"always"` — fix on every save, including auto-save
- `"never"` — disable auto-fix on save

The generic `"source.fixAll"` kind is honored as well.

### Formatting (`rs fmt`)

To use `rs fmt` as the formatter for supported documents, opt in via your VS Code settings (the extension never modifies `editor.defaultFormatter` itself):

```json
{
  "editor.defaultFormatter": "rstack.rstack"
}
```

Formatting runs one `rs fmt` language server per workspace folder and reads `define.fmt()` from the `rstack.config.*` at the **folder root** — matching `rs fmt` run in that directory. Configs in subdirectories are not picked up (open a subdirectory as its own workspace folder if it needs separate formatting settings). Editing the root config restarts the server automatically. Formatting options come exclusively from the project config rather than VS Code's tab/space settings so editor output stays identical to the CLI.

### Error Lens compatibility (Rstest)

If you use the Error Lens extension and want to avoid duplicate inline messages for failed tests, add this to your `settings.json`:

```json
{
  "errorLens.excludeBySource": ["rstest"]
}
```

## Commands

Available from the Command Palette (per-tool commands appear when that tool is active, and all commands are also available from the `Rstack` status bar hover; clicking the status bar item opens the extension log):

| Command | Description |
| --- | --- |
| `Rstack: Show Extension Log` | Open the main `Rstack` output channel. |
| `Rstack: Relaunch Extension` | Tear down every tool, re-run detection and package resolution, and start fresh. |
| `Rstack: Show Rslint Log` | Open the `Rstack: Rslint` output channel. |
| `Rstack: Restart Rslint` | Restart the Rslint integration and re-resolve `@rslint/core`. |
| `Rstack: Show Rstest Log` | Open the `Rstack: Rstest` output channel. |
| `Rstack: Restart Rstest` | Restart the Rstest integration and re-resolve `@rstest/core`. |
| `Rstack: Show rs fmt Log` | Open the `Rstack: rs fmt` output channel. |
| `Rstack: Restart rs fmt` | Restart the `rs fmt` formatter integration and re-resolve `rstack`. |

Additional Rstest actions are available directly in the Test Explorer, gutter menus, test failure messages, and editor tab context menu: **Run in Terminal**, **Update Snapshot**, **Copy Error Output**, **Copy Test Errors**, and **Reveal in Test Explorer**.

## Settings

All settings live under the unified `rstack.*` namespace (there are no `rslint.*` or `rstest.*` settings).

### General

| Setting | Default | Description |
| --- | --- | --- |
| `rstack.nodeExecutable` | `""` | Path to a `node` executable used for project-loading processes (Rslint worker, Rstest worker, and `rs fmt` language server). Supports `${workspaceFolder}`. When empty, uses `node` from `PATH` or your interactive shell. An explicit path below the supported Node.js floor still runs with a status bar warning. |
| `rstack.rstackCli.packagePath` | `""` | Path to an `rstack` package directory or its `package.json` (e.g. `infra/node_modules/rstack`). Relative paths resolve from the workspace folder; supports `${workspaceFolder}`. Used by `rs fmt`, and by Rslint and Rstest when driven by `rstack.config.*`. Use only when `rstack` is not installed in a `node_modules` above the workspace folder. |

> **Note (`rstack.rstackCli.packagePath`):** Your config's `import 'rstack'` automatically resolves to the configured package. On Node 22 and Node 24 below 24.15, this requires syntax Node can load natively (no TypeScript `enum`, `namespace`, or parameter properties, and relative imports must include file extensions).

### Rslint

| Setting | Default | Description |
| --- | --- | --- |
| `rstack.rslint.enable` | `true` | Window-level toggle to enable or disable the Rslint integration. |
| `rstack.rslint.corePath` | `""` | Path to an `@rslint/core` package directory or its `package.json` (relative paths resolve from the workspace folder). Use only to override automatic resolution. |
| `rstack.rslint.trace.server` | `"off"` | LSP trace level (`"off"`, `"messages"`, or `"verbose"`). Applies immediately without restarting; `"verbose"` may include source text and file paths. |

### Rstest

| Setting | Default | Description |
| --- | --- | --- |
| `rstack.rstest.enable` | `true` | Window-level toggle to enable or disable the Rstest integration. |
| `rstack.rstest.corePath` | `""` | Path to an `@rstest/core` package directory or its `package.json` (relative paths resolve from the workspace folder; supports `${workspaceFolder}`). Overrides automatic resolution for both workers and **Run in Terminal**. |
| `rstack.rstest.configFileGlobPattern` | `["**/rstest.config.{mjs,ts,js,cjs,mts,cts}"]` | Glob patterns used to discover Rstest config files. |
| `rstack.rstest.testCaseCollectMethod` | `"ast"` | How test cases are discovered: `"ast"` (fast static analysis) or `"runtime"` (executes the file to collect dynamic cases such as `each`, `for`, or `extend`). |
| `rstack.rstest.applyDiagnostic` | `true` | Show diagnostics in the editor and Problems panel for failed tests. |
| `rstack.rstest.nodeExecArgs` | `[]` | Extra Node arguments passed to the test worker (e.g. `--experimental-vm-modules`); supports `${workspaceFolder}`. |
| `rstack.rstest.nodeEnv` | `null` | Additional environment variables passed to the test worker process. |
| `rstack.rstest.debugNodeEnv` | `null` | Additional environment variables when debugging tests (merged on top of `rstack.rstest.nodeEnv`). |
| `rstack.rstest.debugExclude` | `["<node_internals>/**"]` | Glob patterns for files to skip while debugging tests (`skipFiles`). |
| `rstack.rstest.debugOutFiles` | `[]` | Glob patterns locating generated JavaScript files when source maps are enabled (`outFiles`). |
| `rstack.rstest.terminalShellPath` | `""` | Shell executable used by **Run in Terminal** (leave empty to use the default integrated terminal). On Windows, point to a POSIX-compatible shell (e.g. Git Bash) if test names require quoting. |
| `rstack.rstest.terminalShellArgs` | `[]` | Arguments passed to the shell used by **Run in Terminal**. |

### Formatter (`rs fmt`)

| Setting | Default | Description |
| --- | --- | --- |
| `rstack.fmt.enable` | `true` | Window-level toggle to enable or disable the `rs fmt` formatter integration. |
| `rstack.fmt.trace.server` | `"off"` | LSP trace level (`"off"`, `"messages"`, or `"verbose"`). Applies immediately without restarting; `"messages"` also logs each formatting request's duration. |

## Coming from the standalone extensions

- **Disable or uninstall** the retired `rstack.rslint` and `rstack.rstest` extensions so only one copy of each tool runs.
- **Migrate settings manually** — settings are not carried over automatically; re-enter them under the `rstack.*` keys above.
- **Re-bind custom keybindings** to the new `rstack.*` command IDs.
- **Replace binary overrides** — legacy `rslint.binPath` and `rslint.customBinPath` have no equivalent; use `rstack.rslint.corePath` to point at an `@rslint/core` package directory or its `package.json` if you still need an override.

## Community

- [GitHub](https://github.com/rstackjs/rstack-editor) — report bugs and request features
- [Discord](https://discord.gg/uPSudkun2b) — chat with the team and community

## License

[MIT](https://github.com/rstackjs/rstack-editor/blob/main/LICENSE)
