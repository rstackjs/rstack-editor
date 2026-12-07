# Rstack Editor

<p>
  <a href="https://github.com/rstackjs/rstack-editor/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/rstackjs/rstack-editor/ci.yml?branch=main&style=flat-square&colorA=564341&colorB=EDED91" alt="CI status" /></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=rstack.rstack"><img src="https://vsmarketplacebadges.dev/version/rstack.rstack.svg?style=flat-square&label=VS%20Marketplace&labelColor=564341&color=EDED91" alt="VS Marketplace version" /></a>
  <a href="https://open-vsx.org/extension/rstack/rstack"><img src="https://img.shields.io/open-vsx/v/rstack/rstack?style=flat-square&label=Open%20VSX&colorA=564341&colorB=EDED91" alt="Open VSX version" /></a>
  <a href="https://github.com/rstackjs/rstack-editor/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square&colorA=564341&colorB=EDED91" alt="License" /></a>
</p>

Unified editor support for [Rstack](https://rstack.rs), the fast, unified JavaScript toolchain for developers and agents. Rstack Editor integrates [Rslint](https://rslint.rs), [Rstest](https://rstest.rs), and [rstack-cli](https://github.com/rstackjs/rstack-cli) (`rs fmt`) into a single extension — one install covers the whole toolchain.

> [!IMPORTANT]
>
> **Pre-1.0 software.** Rstack Editor is under active development. Settings, command IDs, and behavior may change between releases. Bug reports and feedback are very welcome.

## What's included

- **Linting (Rslint)** — Real-time diagnostics, clickable rule documentation links, quick fixes, and auto-fix on save for JavaScript and TypeScript, supporting native configs, `rstack.config.*`, and ESLint plugins.
- **Testing (Rstest)** — Native Test Explorer integration to run, debug, watch, and collect coverage for individual tests, suites, or files, with inline failure diagnostics, snapshot updates, and **Run in Terminal**.
- **Formatting (`rs fmt`)** — Project-local document formatting via the `rs fmt` language server, driven by `define.fmt()` in your workspace's `rstack.config.*`.
- **Zero bundled binaries** — Tools resolve directly from your project's `node_modules`, so the editor always runs the same versions as your CLI, with a single `Rstack` status bar item tracking every tool.

## Install

| Registry | Editors | Version | Installs |
| --- | --- | --- | --- |
| [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=rstack.rstack) | VS Code | [![VS Marketplace version](https://vsmarketplacebadges.dev/version-short/rstack.rstack.svg?style=flat-square&label=version&labelColor=564341&color=EDED91)](https://marketplace.visualstudio.com/items?itemName=rstack.rstack) | [![VS Marketplace installs](https://vsmarketplacebadges.dev/installs-short/rstack.rstack.svg?style=flat-square&labelColor=564341&color=EDED91)](https://marketplace.visualstudio.com/items?itemName=rstack.rstack) |
| [Open VSX Registry](https://open-vsx.org/extension/rstack/rstack) | Cursor, Trae, VSCodium, and other VS Code forks | [![Open VSX version](https://img.shields.io/open-vsx/v/rstack/rstack?style=flat-square&label=version&colorA=564341&colorB=EDED91)](https://open-vsx.org/extension/rstack/rstack) | [![Open VSX downloads](https://img.shields.io/open-vsx/dt/rstack/rstack?style=flat-square&label=downloads&colorA=564341&colorB=EDED91)](https://open-vsx.org/extension/rstack/rstack) |

Or search for `rstack.rstack` in your editor's Extensions view.

## Requirements

- **VS Code** `>=1.97.0`
- **Node.js** `22.18–22.x` or `24.3+` (`^22.18.0 || >=24.3.0`)

The extension resolves Rstack tools from your project's `node_modules` and checks them against a support matrix at runtime:

| Package        | Required   |
| -------------- | ---------- |
| `@rslint/core` | `>=0.8.0`  |
| `@rstest/core` | `>=0.12.0` |
| `rstack`       | `>=0.7.6`  |

## Documentation

- [VS Code extension](./packages/vscode/README.md) — features, workspace detection, setup guides, commands, and settings
- [Rstack](https://rstack.rs) · [Rslint](https://rslint.rs) · [Rstest](https://rstest.rs) — documentation for the integrated tools

## Roadmap

Rstack Editor is where Rstack's editor support converges, replacing the standalone [`rstack.rslint`](https://marketplace.visualstudio.com/items?itemName=rstack.rslint) and [`rstack.rstest`](https://marketplace.visualstudio.com/items?itemName=rstack.rstest) extensions with a single install:

| Milestone | Status |
| --- | --- |
| Unified [Rstack](#install) extension on VS Code Marketplace and Open VSX | ✅ Shipped |
| Core features: linting (Rslint), testing (Rstest), formatting (`rs fmt`) | ✅ Shipped |
| Deprecation notices on the standalone extensions' marketplace listings | 🚧 Planned |
| Sunset of the standalone extensions (final releases, listings pointing here) | 🚧 Planned |
| 1.0: stable settings and command IDs | 🚧 Planned |
| Support for other editors (e.g. Zed) | 💡 Exploring |

### About the standalone extensions

The standalone `rstack.rslint` and `rstack.rstest` extensions are retired — all new editor features land in Rstack Editor. They remain published and functional during the transition, but we recommend switching now: install the [Rstack](#install) extension and disable or uninstall the standalone extensions so only one copy of each tool runs.

Settings and keybindings are **not** migrated automatically. Re-enter them under the `rstack.*` keys following the [migration notes](./packages/vscode/README.md#coming-from-the-standalone-extensions).

## Packages

| Name | Description |
| --- | --- |
| [`packages/vscode`](./packages/vscode) | The VS Code extension (`rstack.rstack`) |

## Community

- [GitHub Issues](https://github.com/rstackjs/rstack-editor/issues) — report bugs and request features
- [Discord](https://discord.gg/uPSudkun2b) — chat with the team and community

## Contributing

Contributions are welcome! Read the [Contributing Guide](./CONTRIBUTING.md) for setup, workflow, and release instructions.

## License

Rstack Editor is licensed under the [MIT License](./LICENSE).
