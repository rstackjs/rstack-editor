import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import type vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { logger } from '../../../src/stacks/test/logger';
import {
  RstestApi,
  runningWorkers,
  WATCHER_CLOSE_TIMEOUT_MS,
} from '../../../src/stacks/test/master';
import { nodeRequire } from '../../../src/stacks/test/nodeRequire';
import {
  type NodeProbe,
  configuredNodeBelowFloor,
  resetUserNodeCaches,
} from '../../../src/shared/nodeResolution';
import { status } from '../../../src/stacks/test/status';
import {
  DEBUG_PIPE_ENV,
  DEBUG_PIPE_TOKEN_ENV,
} from '../../../src/stacks/test/shared/socketRpc';
import { TestRunReporter } from '../../../src/stacks/test/testRunReporter';
import type { WorkerInitOptions } from '../../../src/stacks/test/types';
import {
  interceptOutputStreams,
  Worker,
} from '../../../src/stacks/test/worker';
import type { StackState, StatusReporter } from '../../../src/types';
import { createStatusRecorder } from './statusRecorder';

rs.mock('node:child_process', () => {
  const original = createRequire(__filename)(
    'node:child_process',
  ) as typeof import('node:child_process');
  return { ...original, spawn: rs.fn(original.spawn) };
});

// The Rstest runner injects its own `@rstest/core` into every resolution path so
// that test files can import it, which makes "the project has no @rstest/core"
// impossible to stage in-process. `nodeRequire` is therefore wrapped: a lookup
// of `@rstest/core` that has no package directory above the search path fails
// the way Node would, and every other lookup — including the *installed but
// unusable* fixture below — goes to the real resolver untouched.
rs.mock('../../../src/stacks/test/nodeRequire', () => {
  const realRequire = createRequire(__filename);

  const hasInstalledCore = (from: string): boolean => {
    let dir = path.resolve(from);
    for (;;) {
      if (fs.existsSync(path.join(dir, 'node_modules', '@rstest', 'core'))) {
        return true;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  };

  const nodeRequire = ((id: string) => realRequire(id)) as NodeJS.Require;
  nodeRequire.resolve = ((
    specifier: string,
    options?: { paths?: string[] },
  ) => {
    const isCore =
      specifier === '@rstest/core' || specifier.startsWith('@rstest/core/');
    const from = options?.paths?.[0];
    if (isCore && from && !hasInstalledCore(from)) {
      // Same shape as Node's own error; `isModuleNotFoundError` is pinned
      // against a real one in `coreResolution.test.ts`.
      throw Object.assign(new Error(`Cannot find module '${specifier}'`), {
        code: 'MODULE_NOT_FOUND',
      });
    }
    return realRequire.resolve(specifier, options);
  }) as NodeJS.RequireResolve;

  return { nodeRequire };
});

// Everything the extension surfaces: notifications the user cannot miss, the
// output channel, and the terminal a "Run in Terminal" would open.
const shownMessages: string[] = [];
const loggedErrors: string[] = [];
const loggedWarnings: string[] = [];
const createdTerminals: string[] = [];
const settings: Record<string, unknown> = {};
let startDebugging = async (
  _config: vscode.DebugConfiguration,
): Promise<boolean> => true;
const debugEvents = new EventEmitter();
const stopDebugging = rs.fn(async (_session: vscode.DebugSession) => {});

const channel = {
  debug: () => {},
  info: () => {},
  warn: (message: string) => loggedWarnings.push(message),
  error: (message: string) => loggedErrors.push(message),
  show: () => {},
  dispose: () => {},
};

// Adaptation #4: the output channel belongs to the shell and is handed to the
// stack at `register()`. Upstream's `MasterLogger` created its own, so mocking
// `vscode.window.createOutputChannel` was enough; here the binding has to be
// made explicitly or every `logger.error` is a silent no-op.
logger.bind(channel as never);

rs.mock('vscode', () => {
  const vscode = {
    TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
    debug: {
      startDebugging: (
        _workspace: unknown,
        config: vscode.DebugConfiguration,
      ) => startDebugging(config),
      stopDebugging: (session: vscode.DebugSession) => stopDebugging(session),
      onDidStartDebugSession: (fn: (session: vscode.DebugSession) => void) => {
        debugEvents.on('start', fn);
        return {
          dispose: () => {
            debugEvents.off('start', fn);
          },
        };
      },
      onDidTerminateDebugSession: (
        fn: (session: vscode.DebugSession) => void,
      ) => {
        debugEvents.on('end', fn);
        return {
          dispose: () => {
            debugEvents.off('end', fn);
          },
        };
      },
    },
    env: { shell: '/bin/sh' },
    FileCoverage: class {},
    Location: class {},
    Position: class {},
    Range: class {},
    TestMessage: class {
      constructor(public message: string) {}
    },
    Uri: {
      file: (fsPath: string) => ({
        fsPath,
        toString: () => `file://${fsPath}`,
      }),
    },
    extensions: { getExtension: () => undefined },
    window: {
      createOutputChannel: () => channel,
      createTerminal: (options: { name: string }) => {
        createdTerminals.push(options.name);
        return { show: () => {}, sendText: () => {}, dispose: () => {} };
      },
      onDidCloseTerminal: () => ({ dispose: () => {} }),
      showErrorMessage: (message: string) => shownMessages.push(message),
      showWarningMessage: (message: string) => shownMessages.push(message),
      showInformationMessage: (message: string) => shownMessages.push(message),
    },
    workspace: {
      getConfiguration: () => ({
        get: (key: string) => settings[key],
      }),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
    },
  };
  return { ...vscode, default: vscode };
});

// A directory outside the repository, so Node's upward resolution cannot reach
// the workspace `node_modules` and `@rstest/core` is genuinely missing.
const noCoreDir = os.tmpdir();

// The opposite fixture: a cwd where `@rstest/core` resolves, for suites whose
// case under test sits past the resolution step.
const packageDir = path.resolve(__dirname, '../../..');

// Seeding the memo is how the probe is injected: `resolveWorkerNodeCommand`
// takes no probe option (it is called from deep inside a spawn path), and the
// memo is keyed by executable path, so a seeded entry is the answer it gets.
const seedNodeProbe = (executable: string, probe: NodeProbe) =>
  configuredNodeBelowFloor(executable, {
    probe: () => Promise.resolve(probe),
  });

// Settings are a module-level bag every suite writes into; clearing them per
// test keeps one suite's configuration from leaking into the next.
afterEach(() => {
  for (const key of Object.keys(settings)) delete settings[key];
});

const createApi = (cwd = noCoreDir, rstestResolutionDir = cwd) => {
  const workspace = { uri: { fsPath: cwd } };
  // `sourceUri` backs the per-project status latch key, which the version
  // check on the spawn path reads before anything can fail.
  const project = {
    sourceUri: { toString: () => `test://${cwd}` },
    source: {},
  };
  return new RstestApi(
    workspace as any,
    cwd,
    `${cwd}/rstest.config.ts`,
    project as any,
    rstestResolutionDir,
  );
};

const writeCoreInstall = (root: string, version = '0.12.0') => {
  const packageDir = path.join(root, 'node_modules', '@rstest', 'core');
  // Mirror `@rstest/core` 1.0's exports-only layout (no `main`, no root
  // `index.js`) so directory-path resolution regressions cannot hide behind
  // Node's implicit `index.js` fallback.
  const entry = path.join(packageDir, 'dist', 'index.js');
  const apiEntry = path.join(packageDir, 'dist', 'api', 'index.js');
  const bin = path.join(packageDir, 'bin', 'rstest.js');
  fs.mkdirSync(path.dirname(apiEntry), { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@rstest/core',
      version,
      exports: {
        '.': './dist/index.js',
        './api': './dist/api/index.js',
        './package.json': './package.json',
      },
      bin: { rstest: 'bin/rstest.js' },
    }),
  );
  fs.writeFileSync(entry, 'module.exports = {};\n');
  fs.writeFileSync(apiEntry, 'module.exports = {};\n');
  fs.writeFileSync(bin, '#!/usr/bin/env node\n');
  return { packageDir, entry, apiEntry, bin };
};

const resolveRstestPaths = (api: RstestApi) => ({
  paths: (api as any).resolveRstestPaths() as {
    apiPath: string;
    rstestPath: string;
  },
  bin: (api as any).resolveRstestBin() as string,
});

describe('RstestApi package-resolution anchor', () => {
  let root: string;
  let cwd: string;
  /** pnpm's virtual-store entry: `rstack` and its `@rstest/core` are siblings here. */
  let storeEntry: string;
  let rstackDir: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-resolution-')),
    );
    cwd = path.join(root, 'app');
    storeEntry = path.join(cwd, 'node_modules', '.pnpm', 'rstack@0.6.1');
    rstackDir = path.join(storeEntry, 'node_modules', 'rstack');
    fs.mkdirSync(rstackDir, { recursive: true });
    loggedErrors.length = 0;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps native projects anchored at their cwd', () => {
    const native = writeCoreInstall(cwd);
    writeCoreInstall(storeEntry);

    expect(resolveRstestPaths(createApi(cwd))).toEqual({
      paths: {
        apiPath: native.apiEntry,
        rstestPath: native.entry,
      },
      bin: native.bin,
    });
  });

  it('anchors bridged projects at the resolved rstack directory', () => {
    writeCoreInstall(cwd);
    const bridged = writeCoreInstall(storeEntry);

    expect(resolveRstestPaths(createApi(cwd, rstackDir))).toEqual({
      paths: {
        apiPath: bridged.apiEntry,
        rstestPath: bridged.entry,
      },
      bin: bridged.bin,
    });
  });

  it.each(['directory', 'relative', 'workspaceFolder'])(
    'lets corePath override the bridge anchor (%s)',
    (form) => {
      writeCoreInstall(storeEntry);
      const configured = writeCoreInstall(path.join(root, 'configured'));
      settings.corePath =
        form === 'relative'
          ? path.relative(cwd, configured.packageDir)
          : form === 'workspaceFolder'
            ? '${workspaceFolder}/' + path.relative(cwd, configured.packageDir)
            : configured.packageDir;

      expect(resolveRstestPaths(createApi(cwd, rstackDir))).toEqual({
        paths: {
          apiPath: configured.apiEntry,
          rstestPath: configured.entry,
        },
        bin: configured.bin,
      });
    },
  );

  it('resolves exports-only core entries outside node_modules by self-reference', () => {
    const installed = writeCoreInstall(root, '1.0.0');
    const packageDir = path.join(root, 'vendor', 'rstest-core');
    fs.mkdirSync(path.dirname(packageDir), { recursive: true });
    fs.renameSync(installed.packageDir, packageDir);
    settings.corePath = path.join(packageDir, 'package.json');

    expect(resolveRstestPaths(createApi(cwd))).toEqual({
      paths: {
        apiPath: path.join(packageDir, 'dist', 'api', 'index.js'),
        rstestPath: path.join(packageDir, 'dist', 'index.js'),
      },
      bin: path.join(packageDir, 'bin', 'rstest.js'),
    });
  });

  it('deduplicates each unsupported-version message until a supported version resolves', () => {
    writeCoreInstall(cwd, '0.5.0');
    const api = createApi(cwd);

    resolveRstestPaths(api);
    resolveRstestPaths(api);
    expect(loggedErrors).toEqual([
      `Unsupported @rstest/core version 0.5.0 resolved from ${cwd}`,
    ]);

    writeCoreInstall(cwd, '0.4.0');
    resolveRstestPaths(api);
    expect(loggedErrors.at(-1)).toBe(
      `Unsupported @rstest/core version 0.4.0 resolved from ${cwd}`,
    );

    writeCoreInstall(cwd);
    resolveRstestPaths(api);
    writeCoreInstall(cwd, '0.4.0');
    resolveRstestPaths(api);
    expect(loggedErrors).toHaveLength(3);

    resolveRstestPaths(createApi(cwd));
    expect(loggedErrors).toHaveLength(4);
  });

  it('rejects 0.11 before spawning and reports only a version mismatch', async () => {
    writeCoreInstall(cwd, '0.11.12');
    const recorder = createStatusRecorder();
    status.bind(recorder.reporter);
    shownMessages.length = 0;
    rs.mocked(spawn).mockClear();
    try {
      await expect(createApi(cwd).createChildProcess()).rejects.toMatchObject({
        name: 'ReportedRstestResolutionError',
      });
      expect(recorder.reported.at(-1)).toEqual({
        kind: 'version-mismatch',
        detail:
          '@rstest/core 0.11.12 is not supported, this extension requires >=0.12.0',
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(shownMessages).toEqual([]);
    } finally {
      status.unbind();
    }
  });
});

describe('RstestApi with a missing @rstest/core', () => {
  beforeEach(() => {
    shownMessages.length = 0;
    loggedErrors.length = 0;
    createdTerminals.length = 0;
    for (const key of Object.keys(settings)) delete settings[key];
  });

  it('should warn with the way out instead of notifying, while discovering projects', async () => {
    // The uniform not-installed policy: a `disabled` status with the way
    // out plus one warn line, never a crash and never a notification.
    loggedWarnings.length = 0;
    const { reporter, reported } = createStatusRecorder();
    status.bind(reporter);
    try {
      await expect(createApi().getNormalizedConfig()).rejects.toThrow(
        'Failed to resolve rstest path',
      );
    } finally {
      status.unbind();
    }
    expect(shownMessages).toEqual([]);
    expect(loggedErrors).toEqual([]);
    const logged = loggedWarnings.join('\n');
    expect(logged).toContain('@rstest/core is not installed');
    expect(logged).toContain(`searched from ${noCoreDir}`);
    expect(logged).toContain('corePath');
    expect(logged).not.toContain('Require stack');
    expect(reported).toEqual([
      {
        kind: 'disabled',
        reason:
          '@rstest/core is not installed (node_modules missing) — install it, then run "Rstack: Restart Rstest" if this status stays',
      },
    ]);
  });

  it('should stay silent while listing tests', async () => {
    await expect(createApi().listTests()).rejects.toThrow(
      'Failed to resolve rstest path',
    );
    expect(shownMessages).toEqual([]);
  });

  it('should stay silent while running tests', async () => {
    await expect(
      createApi().runTest({ run: {} as any, token: {} as any }),
    ).rejects.toThrow('Failed to resolve rstest path');
    expect(shownMessages).toEqual([]);
  });

  it('should stay silent, and open no terminal, for a terminal run', () => {
    createApi().runInTerminal({});
    expect(shownMessages).toEqual([]);
    expect(createdTerminals).toEqual([]);
  });
});

// Installed but unusable — an interrupted install, or a workspace link that
// has not been built. Advising an install would be wrong, and staying silent
// would hide a broken state the user has to repair.
describe('RstestApi with an unusable @rstest/core', () => {
  let root: string;

  beforeEach(() => {
    shownMessages.length = 0;
    loggedErrors.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-vscode-'));
    const pkgDir = path.join(root, 'node_modules', '@rstest', 'core');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      '{"name":"@rstest/core","version":"9.9.9","main":"./gone.js"}',
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('should notify instead of reporting it as not installed', async () => {
    await expect(createApi(root).getNormalizedConfig()).rejects.toThrow();
    expect(shownMessages).toHaveLength(1);
    expect(shownMessages[0]).toContain('gone.js');
    expect(loggedErrors.join('\n')).not.toContain(
      'Install the project dependencies',
    );
  });
});

// A configured `corePath` that does not resolve is not the
// "dependencies are not installed yet" state — the user picked that path and
// has to fix it, so silence would strand them.
describe('RstestApi with an unresolvable corePath', () => {
  const configured = `${noCoreDir}/vendor/core/package.json`;

  beforeEach(() => {
    shownMessages.length = 0;
    settings.corePath = configured;
  });

  it('should notify while discovering projects with an invalid directory', async () => {
    settings.corePath = path.dirname(configured);
    await expect(createApi().getNormalizedConfig()).rejects.toThrow();
    expect(shownMessages).toHaveLength(1);
    expect(shownMessages[0]).toContain('rstack.rstest.corePath');
    expect(shownMessages[0]).toContain(configured);
  });

  it('deduplicates a resolution error until resolution succeeds', () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-vscode-')),
    );
    const installed = writeCoreInstall(root);
    const api = createApi(root);
    const resolve = () => (api as any).resolveRstestPaths();

    try {
      expect(resolve).toThrow();
      expect(resolve).toThrow();
      expect(shownMessages).toHaveLength(1);

      settings.corePath = path.join(installed.packageDir, 'package.json');
      expect(resolve().rstestPath).toBe(installed.entry);

      settings.corePath = configured;
      expect(resolve).toThrow();
      expect(shownMessages).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('deduplicates package metadata errors and toasts together until recovery', () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-log-')),
    );
    const installed = writeCoreInstall(root);
    const metadata = path.join(installed.packageDir, 'package.json');
    settings.corePath = metadata;
    loggedErrors.length = 0;
    const original = nodeRequire.resolve;
    let broken = true;
    const spy = rs
      .spyOn(nodeRequire, 'resolve')
      .mockImplementation((specifier, options) => {
        if (broken && specifier === metadata)
          throw new Error('incomplete package metadata');
        return original(specifier, options);
      });
    const api = createApi(root);
    const resolve = () => (api as any).resolveRstestPaths();
    try {
      expect(resolve()).toBeUndefined();
      expect(resolve()).toBeUndefined();
      expect(shownMessages).toHaveLength(1);
      expect(loggedErrors).toHaveLength(1);
      broken = false;
      expect(resolve().rstestPath).toBe(installed.entry);
      broken = true;
      expect(resolve()).toBeUndefined();
      expect(shownMessages).toHaveLength(2);
      expect(loggedErrors).toHaveLength(2);
    } finally {
      spy.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('should notify for a terminal run', () => {
    createApi().runInTerminal({});
    expect(shownMessages).toHaveLength(1);
    expect(shownMessages[0]).toContain('rstack.rstest.corePath');
    expect(createdTerminals).toEqual([]);
  });

  it('reports invalid JSON in the configured corePath package.json', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-invalid-pkg-'));
    try {
      fs.writeFileSync(path.join(root, 'package.json'), '{');
      settings.corePath = root;
      await expect(createApi(root).getNormalizedConfig()).rejects.toThrow(
        'Cannot read or parse package.json at the configured "rstack.rstest.corePath"',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a corePath pointing to a non-core package', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-wrong-pkg-')),
    );
    writeCoreInstall(root, '1.0.0');
    const otherPkg = path.join(root, 'node_modules', '@rstest', 'coverage');
    fs.mkdirSync(otherPkg, { recursive: true });
    fs.writeFileSync(
      path.join(otherPkg, 'package.json'),
      JSON.stringify({ name: '@rstest/coverage-istanbul', version: '1.0.0' }),
    );
    settings.corePath = otherPkg;

    try {
      const api = createApi(root);
      await expect(api.getNormalizedConfig()).rejects.toThrow(
        '@rstest/coverage-istanbul',
      );
      api.runInTerminal({});
      expect(shownMessages).toHaveLength(2);
      expect(
        shownMessages.every((message) =>
          message.includes('@rstest/coverage-istanbul'),
        ),
      ).toBe(true);
      expect(createdTerminals).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// An explicit `nodeExecutable` is the escape hatch and is always honoured — but
// a setting pointed at a Node that has since fallen below the floor is the very
// failure the worker-runtime adaptation exists to catch, and the spawn succeeds,
// so nothing else would ever say so.
describe('RstestApi with a configured nodeExecutable', () => {
  const configuredNode = '/opt/node/bin/node';
  const mismatches: string[] = [];
  // `running` is what the holder repaints once its last latch is cleared, so
  // counting it observes an advisory being forgotten.
  let repaints = 0;

  // Adaptation #4 again: the stack reports through a singleton that no-ops
  // while unbound, which is what every other suite in this file sees.
  const reporter: StatusReporter = {
    stack: 'rstest',
    report: () => {},
    starting: () => {},
    running: () => {
      repaints += 1;
    },
    crashed: () => {},
    versionMismatch: (detail) => mismatches.push(detail),
  };

  const seedProbe = (probe: NodeProbe) => seedNodeProbe(configuredNode, probe);

  // Reaching the private method keeps these cases on the decision under test
  // instead of spawning a real worker process for each one.
  const resolveWorkerNodeCommand = (api: RstestApi) =>
    (api as any).resolveWorkerNodeCommand() as Promise<{
      nodeExecutable: string;
    }>;

  beforeEach(() => {
    mismatches.length = 0;
    repaints = 0;
    resetUserNodeCaches();
    status.bind(reporter);
    // The shared pin is read by its fully-qualified name through a section-less
    // `getConfiguration(undefined, folder)`, so the stub key carries the dots.
    settings['rstack.nodeExecutable'] = configuredNode;
  });

  afterEach(() => {
    status.unbind();
    resetUserNodeCaches();
  });

  // The verdict is reported off the spawn path, so a spawn resolves before the
  // report lands; awaiting the (memoized) verdict is what settles it.
  const settleVerdict = () => configuredNodeBelowFloor(configuredNode);

  it('should stay silent when the configured executable clears the floor', async () => {
    await seedProbe({ kind: 'ok', version: '24.3.0' });
    const { nodeExecutable } = await resolveWorkerNodeCommand(createApi());
    await settleVerdict();
    expect(nodeExecutable).toBe(configuredNode);
    expect(mismatches).toEqual([]);
  });

  // The wording itself is `nodeResolution.test.ts`'s to pin; what this level
  // owns is the wiring — a verdict reaches the status, and the executable is
  // handed back regardless.
  it('should report a below-floor executable and still run with it', async () => {
    await seedProbe({ kind: 'ok', version: '20.19.4' });
    const { nodeExecutable } = await resolveWorkerNodeCommand(createApi());
    await settleVerdict();
    // Never refused: the setting is the escape hatch.
    expect(nodeExecutable).toBe(configuredNode);
    expect(mismatches).toHaveLength(1);
  });

  it('should scope the advisory to the project and forget it on dispose', async () => {
    await seedProbe({ kind: 'ok', version: '20.19.4' });
    const api = createApi();
    await resolveWorkerNodeCommand(api);
    await settleVerdict();
    expect(mismatches).toHaveLength(1);
    // The advisory is the project's fact: disposing the project clears its
    // latch, and the repaint to `running` is only reachable with no latch
    // left — a host-keyed advisory would have stayed stuck instead.
    api.dispose();
    expect(repaints).toBe(1);
  });

  // The two mid-flight races a settings-triggered restart makes reachable:
  // the verdict and the spawn each cross an await that can outlive `dispose()`.
  it('should drop a verdict that settles after dispose', async () => {
    await seedProbe({ kind: 'ok', version: '20.19.4' });
    const api = createApi();
    const pending = resolveWorkerNodeCommand(api);
    api.dispose();
    await pending;
    await settleVerdict();
    expect(mismatches).toEqual([]);
  });

  it('should refuse to spawn a worker after dispose', async () => {
    // The seed keeps the configured executable's probe off the real spawn
    // path, so the abort observed is the disposed check and not an earlier
    // resolution failure.
    await seedProbe({ kind: 'ok', version: '24.3.0' });
    const api = createApi(packageDir);
    const spawnMock = rs.mocked(spawn);
    spawnMock.mockClear();
    const spawning = api.createChildProcess();
    api.dispose();
    await expect(spawning).rejects.toThrow('disposed');
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// Worker spawn failures: only the wrong-executable case is the user's to fix
// (and keeps its notification); the rest is absorbed — the rationale lives on
// the guard and the 'error' handler in `master.ts`.
describe('RstestApi worker spawn failures', () => {
  let api: RstestApi | undefined;
  let reported: StackState[];

  const crashes = () => reported.filter((state) => state.kind === 'crashed');

  const seedConfiguredNode = (executable: string) => {
    settings['rstack.nodeExecutable'] = executable;
    return seedNodeProbe(executable, { kind: 'ok', version: '24.3.0' });
  };

  beforeEach(() => {
    shownMessages.length = 0;
    loggedWarnings.length = 0;
    resetUserNodeCaches();
    const recorder = createStatusRecorder();
    reported = recorder.reported;
    status.bind(recorder.reporter);
  });

  afterEach(() => {
    api?.dispose();
    api = undefined;
    status.unbind();
    resetUserNodeCaches();
  });

  it('should log, not notify, when the spawn cwd no longer exists', async () => {
    await seedConfiguredNode(process.execPath);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-gone-'));
    // Default resolution anchors at the (deleted) cwd on purpose: the guard
    // must fire before package resolution, which would otherwise misread the
    // deleted directory as "@rstest/core is not installed".
    api = createApi(cwd);
    fs.rmSync(cwd, { recursive: true, force: true });

    // The reported-error class keeps the quiet classification through the
    // callers — `logUnlessReported` must not re-log this as a failure.
    await expect(api.createChildProcess()).rejects.toMatchObject({
      name: 'ReportedRstestResolutionError',
      message: expect.stringContaining('no longer exists'),
    });

    expect(shownMessages).toEqual([]);
    expect(reported).toEqual([]);
    expect(loggedWarnings.join('\n')).toContain(cwd);
  });

  it('should keep notifying when the executable itself fails to spawn', async () => {
    await seedConfiguredNode(path.join(os.tmpdir(), 'no-such-node-xyz'));
    api = createApi(packageDir);

    await api.createChildProcess();
    await expect
      .poll(() => shownMessages[0] ?? '', { timeout: 5000 })
      .toContain('Rstest worker process failed');

    expect(crashes()).toHaveLength(1);
  });

  it('should absorb a post-spawn error instead of notifying', async () => {
    await seedConfiguredNode(process.execPath);
    // `--eval` wins over the worker script path, so the child is a plain
    // long-lived node — the point is the handler, not the worker protocol.
    settings.nodeExecArgs = [
      '--eval',
      'console.log("worker-up"); setInterval(() => {}, 1000)',
    ];
    api = createApi(packageDir);
    const spawnMock = rs.mocked(spawn);
    spawnMock.mockClear();
    try {
      const { worker } = await api.createChildProcess();
      const child = spawnMock.mock.results[0].value!;
      // Await the child's first stdout chunk, not the 'spawn' event: Node gives
      // no timing guarantee for 'spawn' relative to this continuation, while
      // stream data is buffered until a listener attaches — and 'spawn' (which
      // precedes all other events, setting the handler's latch) is guaranteed
      // delivered by the time data flows.
      await new Promise<void>((resolve) => {
        child.stdout?.on('data', () => resolve());
      });
      child.emit('error', new Error('write EPIPE'));
      expect(shownMessages).toEqual([]);
      expect(crashes()).toEqual([]);
      worker.$close();
    } finally {
      spawnMock.mockClear();
    }
  });
});

it('closes the config worker when config evaluation rejects', async () => {
  const api = createApi();
  const close = rs.fn();
  rs.spyOn(api, 'createChildProcess').mockResolvedValue({
    apiPath: '/project/rstest/api',
    rstestPath: '/project/rstest',
    worker: {
      getNormalizedConfig: async () => {
        throw new SyntaxError('Invalid config');
      },
      $close: close,
    },
  } as never);
  try {
    await expect(api.getNormalizedConfig()).rejects.toThrow('Invalid config');
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    await api.dispose();
  }
});

describe('RstestApi graceful disposal', () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it('waits for watcher teardown before terminating the worker', async () => {
    const api = createApi();
    const order: string[] = [];
    const teardown = Promise.withResolvers<void>();
    const worker = {
      closeWatcher: rs.fn(async () => {
        await teardown.promise;
        order.push('teardown');
      }),
      $close: rs.fn(() => order.push('kill')),
    };
    (api as any).workers = new Set([worker]);

    const disposal = api.dispose();
    await Promise.resolve();
    expect(order).toEqual([]);

    teardown.resolve();
    await disposal;

    expect(worker.closeWatcher).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['teardown', 'kill']);
  });
});

class MockRstestProcess extends EventEmitter {
  static nextPid = 10_000;
  connected = true;
  respondToClose = true;
  killSignals: (NodeJS.Signals | number | undefined)[] = [];
  pid = MockRstestProcess.nextPid++;
  stderr = new EventEmitter();
  stdout = new EventEmitter();

  send(data: unknown): boolean {
    const request = data as { i?: string; m?: string; t?: string };
    if (
      this.respondToClose &&
      request.t === 'q' &&
      request.i &&
      request.m === 'closeWatcher'
    ) {
      this.emit('message', { t: 's', i: request.i, r: undefined });
    }
    return true;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    this.connected = false;
    queueMicrotask(() => this.emit('exit', 0, signal));
    return true;
  }
}

const spawnedProcesses: MockRstestProcess[] = [];
const realSpawn = createRequire(__filename)('node:child_process')
  .spawn as typeof spawn;

const mockWorker = (
  api: RstestApi,
  runTest: (data: WorkerInitOptions) => Promise<void> = async () => {},
) => {
  const worker = {
    $close: rs.fn(),
    closeWatcher: rs.fn(async () => {}),
    listTests: rs.fn(async () => []),
    runTest: rs.fn(runTest),
  };
  rs.spyOn(api, 'createChildProcess').mockResolvedValue({
    worker,
    apiPath: '/rstest/api.js',
    rstestPath: '/rstest/index.js',
  } as any);
  return worker;
};

const createInFlightOneShotWorker = (shouldReject = false) => {
  const order: string[] = [];
  const runStarted = Promise.withResolvers<void>();
  const runFinished = Promise.withResolvers<void>();
  const worker = new Worker();
  rs.spyOn(worker as any, 'init').mockResolvedValue({
    command: 'run',
    fileFilters: undefined,
    rstest: {
      run: async () => {
        runStarted.resolve();
        await runFinished.promise;
        order.push('teardown');
        if (shouldReject) throw new Error('test run failed');
        return { status: 'passed', unhandledErrors: [] };
      },
    },
  });
  return {
    worker,
    order,
    started: runStarted.promise,
    finish: runFinished.resolve,
  };
};

const createRunContext = () => {
  const output: string[] = [];
  let cancellationHandler: (() => void) | undefined;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested: (handler: () => void) => {
      cancellationHandler = handler;
      return { dispose: () => {} };
    },
  };
  return {
    output,
    run: { appendOutput: (message: string) => output.push(message) } as any,
    token: token as any,
    cancel() {
      token.isCancellationRequested = true;
      cancellationHandler?.();
    },
  };
};

const setupTwoCaseFile = (
  api: RstestApi,
  testPath: string,
  failedLabel: string,
  runningLabel: string,
) => {
  const failedItem = { label: failedLabel, children: new Map() };
  const runningItem = { label: runningLabel, children: new Map() };
  const fileItem = {
    label: path.basename(testPath),
    children: new Map([
      [failedItem.label, failedItem],
      [runningItem.label, runningItem],
    ]),
  };
  (api.project as any).testFiles = new Map([
    [`file://${testPath}`, { testItem: fileItem }],
  ]);
  const reportFailureThenStart = async (
    reporter: TestRunReporter,
    errorMessage: string,
  ) => {
    await reporter.onTestCaseResult({
      testId: 'case:1',
      testPath,
      name: failedLabel,
      parentNames: [],
      project: 'default',
      status: 'failed',
      duration: 1,
      errors: [{ message: errorMessage }],
    } as any);
    reporter.onTestCaseStart({
      testId: 'case:2',
      testPath,
      name: runningLabel,
      parentNames: [],
      project: 'default',
    } as any);
  };
  return { failedItem, runningItem, reportFailureThenStart };
};

describe('Rstest public API', () => {
  beforeEach(async () => {
    spawnedProcesses.length = 0;
    shownMessages.length = 0;
    loggedWarnings.length = 0;
    startDebugging = async () => true;
    stopDebugging.mockClear();
    resetUserNodeCaches();
    settings['rstack.nodeExecutable'] = process.execPath;
    await configuredNodeBelowFloor(process.execPath, {
      probe: async () => ({ kind: 'ok', version: '24.0.0' }),
    });
    rs.mocked(spawn).mockImplementation(() => {
      const child = new MockRstestProcess();
      spawnedProcesses.push(child);
      return child as never;
    });
  });

  afterEach(() => {
    status.unbind();
    resetUserNodeCaches();
    rs.useRealTimers();
    rs.restoreAllMocks();
    rs.mocked(spawn).mockImplementation(realSpawn);
    for (const key of Object.keys(settings)) delete settings[key];
  });

  describe('Rstest public test listing', () => {
    it('quotes file paths for targeted runtime discovery', async () => {
      const api = createApi();
      const worker = mockWorker(api);
      await api.listTests(['/x/file.test.ts']);
      expect(worker.listTests).toHaveBeenCalledWith(
        expect.objectContaining({ fileFilters: ['"/x/file.test.ts"'] }),
      );
    });

    it('returns file rows together with declarations for full discovery', async () => {
      const testPath = '/x/empty.test.ts';
      const declaration = {
        fullName: 'case',
        name: 'case',
        parentNames: [],
        project: 'rstest',
        testPath,
        type: 'case',
      } as const;
      const file = { project: 'rstest', testPath, type: 'file' } as const;
      const listTests = rs.fn(async ({ filesOnly }: { filesOnly?: boolean }) =>
        filesOnly ? [file] : [declaration],
      );
      const worker = new Worker();
      rs.spyOn(worker as any, 'init').mockResolvedValue({
        fileFilters: undefined,
        rstest: { listTests },
      });
      await expect(worker.listTests({} as WorkerInitOptions)).resolves.toEqual([
        file,
        declaration,
      ]);
      expect(listTests).toHaveBeenCalledWith({
        filesOnly: true,
        filters: undefined,
      });
    });

    it('collects declarations only for filtered refreshes', async () => {
      const testPath = '/x/example.test.ts';
      const declaration = {
        fullName: 'case',
        name: 'case',
        parentNames: [],
        project: 'rstest',
        testPath,
        type: 'case',
      } as const;
      const listTests = rs.fn(async () => [declaration]);
      const worker = new Worker();
      rs.spyOn(worker as any, 'init').mockResolvedValue({
        fileFilters: [`"${testPath}"`],
        rstest: { listTests },
      });
      await expect(worker.listTests({} as WorkerInitOptions)).resolves.toEqual([
        declaration,
      ]);
      expect(listTests).toHaveBeenCalledTimes(1);
      expect(listTests).toHaveBeenCalledWith({
        filters: [`"${testPath}"`],
        includeTaskLocation: true,
        includeSuites: true,
      });
    });

    it('closes the worker when test collection rejects', async () => {
      const api = createApi();
      const worker = {
        $close: rs.fn(() => runningWorkers.delete(worker as any)),
        listTests: rs.fn(async () => {
          throw new Error('Test collection failed.');
        }),
      };
      runningWorkers.add(worker as any);
      rs.spyOn(api, 'createChildProcess').mockResolvedValue({
        worker,
        apiPath: '/rstest/api.js',
        rstestPath: '/rstest/index.js',
      } as any);
      await expect(api.listTests()).rejects.toThrow('Test collection failed.');
      expect(worker.$close).toHaveBeenCalledTimes(1);
    });
  });

  describe('Rstest public run lifecycle', () => {
    it('passes a selected test name to the run operation', async () => {
      const engineRun = rs.fn(async () => ({
        status: 'passed',
        unhandledErrors: [],
      }));
      const worker = new Worker();
      rs.spyOn(worker as any, 'init').mockResolvedValue({
        command: 'run',
        fileFilters: ['"/x/file.test.ts"'],
        rstest: { run: engineRun },
      });

      await worker.runTest({
        testNamePattern: '^selected test$',
      } as WorkerInitOptions);

      expect(engineRun).toHaveBeenCalledWith({
        filters: ['"/x/file.test.ts"'],
        testNamePattern: '^selected test$',
      });
    });

    it.each([
      { filter: '/x/tests', kind: 'folder' },
      { filter: '"/x/tests/file.test.ts"', kind: 'file' },
    ])('forwards the $kind path without a filter mode', async ({ filter }) => {
      const api = createApi();
      const engineRun = rs.fn(async () => ({
        status: 'passed',
        unhandledErrors: [],
      }));
      const coreWorker = new Worker();
      rs.spyOn(coreWorker as any, 'init').mockResolvedValue({
        command: 'run',
        fileFilters: [filter],
        rstest: { run: engineRun },
      });
      const worker = mockWorker(api, (data) => coreWorker.runTest(data));
      const { run, token } = createRunContext();
      await api.runTest({ fileFilter: filter, run, token });
      expect(worker.runTest).toHaveBeenCalledWith(
        expect.objectContaining({ fileFilters: [filter] }),
      );
      expect(engineRun).toHaveBeenCalledWith({ filters: [filter] });
    });

    it('finishes when a worker resolves without a reporter end event', async () => {
      const api = createApi();
      const worker = mockWorker(api);
      const { run, token } = createRunContext();
      await expect(api.runTest({ run, token })).resolves.toBeUndefined();
      expect(worker.$close).toHaveBeenCalledTimes(1);
    });

    it('surfaces every unhandled error from a one-shot run', async () => {
      const api = createApi();
      const coreWorker = new Worker();
      rs.spyOn(coreWorker as any, 'init').mockResolvedValue({
        command: 'run',
        fileFilters: undefined,
        rstest: {
          run: async () => ({
            status: 'error',
            unhandledErrors: [
              { message: 'Build failed' },
              { message: 'Invalid config' },
            ],
          }),
        },
      });
      const worker = mockWorker(api, (data) => coreWorker.runTest(data));
      const { output, run, token } = createRunContext();
      await api.runTest({ run, token });
      expect(worker.$close).toHaveBeenCalledTimes(1);
      expect(output.join('')).toContain('Build failed\r\n\r\nInvalid config');
      expect(shownMessages).toContain(
        'Rstest test run failed: Build failed\n\nInvalid config',
      );
    });

    it('does not surface ordinary test failures as a global run error', async () => {
      const api = createApi();
      const coreWorker = new Worker();
      rs.spyOn(coreWorker as any, 'init').mockResolvedValue({
        command: 'run',
        fileFilters: undefined,
        rstest: {
          run: async () => ({
            status: 'failed',
            summary: { tests: { failed: 1 }, files: { failed: 1 } },
            unhandledErrors: [],
          }),
        },
      });
      mockWorker(api, (data) => coreWorker.runTest(data));
      const { output, run, token } = createRunContext();
      await api.runTest({ run, token });
      expect(output).toEqual([]);
      expect(shownMessages).toEqual([]);
    });

    it('waits for an active one-shot run when cancellation closes the worker', async () => {
      const api = createApi();
      const {
        worker: coreWorker,
        order,
        started,
        finish,
      } = createInFlightOneShotWorker();
      const worker = mockWorker(api, (data) => coreWorker.runTest(data));
      worker.closeWatcher.mockImplementation(() => coreWorker.closeWatcher());
      worker.$close.mockImplementation(() => {
        if ((worker as any).$closed) return;
        (worker as any).$closed = true;
        order.push('kill');
      });
      const { run, token, cancel } = createRunContext();
      const running = api.runTest({ run, token });
      await started;
      cancel();
      await new Promise<void>((resolve) => setTimeout(resolve));
      expect(worker.$close).not.toHaveBeenCalled();
      finish();
      await running;
      await expect.poll(() => worker.$close.mock.calls.length).toBe(1);
      expect(order).toEqual(['teardown', 'kill']);
    });

    // COMPAT(rstest<0.13): the `fail` row is the legacy vocabulary; delete it
    // with the compat shim.
    it.each(['failed', 'fail'])(
      'surfaces coverage failures without test-level failures (status: %s)',
      async (status) => {
        const api = createApi();
        const coreWorker = new Worker();
        rs.spyOn(coreWorker as any, 'init').mockResolvedValue({
          command: 'run',
          fileFilters: undefined,
          rstest: {
            run: async () => ({
              status,
              summary: { tests: { failed: 0 }, files: { failed: 0 } },
              unhandledErrors: [],
            }),
          },
        });
        mockWorker(api, (data) => coreWorker.runTest(data));
        const { output, run, token } = createRunContext();
        await api.runTest({ run, token });
        expect(output.join('')).toContain(
          'Rstest run failed without test-level failures',
        );
        expect(shownMessages[0]).toContain(
          'coverage report errors or unmet coverage thresholds',
        );
      },
    );

    it('finishes a rejected continuous run and surfaces its error', async () => {
      const api = createApi();
      const worker = mockWorker(api, async () => {
        throw new Error('Browser launch failed');
      });
      const { output, run, token } = createRunContext();
      await api.runTest({ run, token, continuous: true });
      expect(worker.$close).toHaveBeenCalledTimes(1);
      expect(output.join('')).toContain('Browser launch failed');
    });

    it('waits for continuous worker startup after the first reporter cycle', async () => {
      const api = createApi();
      const startup = Promise.withResolvers<void>();
      let reporter: TestRunReporter | undefined;
      const worker = {
        $close: rs.fn(),
        closeWatcher: rs.fn(async () => {}),
        runTest: rs.fn(() => startup.promise),
      };
      rs.spyOn(api, 'createChildProcess').mockImplementation(async (value) => {
        reporter = value;
        return {
          worker,
          apiPath: '/rstest/api.js',
          rstestPath: '/rstest/index.js',
        } as any;
      });
      const { run, token } = createRunContext();
      const order: string[] = [];
      run.appendOutput = () => order.push('output');
      run.end = () => order.push('end');
      const hostRun = api
        .runTest({ run, token, continuous: true })
        .finally(() => run.end());
      await Promise.resolve();
      reporter!.onWatchCycleEnd();
      reporter!.onOutput('Waiting for file changes...');
      await Promise.resolve();
      expect(order).toEqual(['output']);
      startup.resolve();
      await hostRun;
      expect(order).toEqual(['output', 'end']);
    });

    it('passes onResult to rstest.watch and restores fallback output capture on closeWatcher', async () => {
      const write = rs.fn(() => true);
      const stderr: Pick<NodeJS.WriteStream, 'write'> = { write };
      const onOutput = rs.fn();
      const restoreOutput = rs.fn(
        interceptOutputStreams(onOutput, {
          stdout: { write: () => true },
          stderr,
        }),
      );
      const watch = rs.fn(async () => ({
        close: async () => {
          stderr.write('teardown failed\n');
        },
      }));
      const coreWorker = new Worker();
      rs.spyOn(coreWorker as any, 'init').mockResolvedValue({
        command: 'watch',
        restoreOutput,
        rstest: { watch },
      });

      await coreWorker.runTest({ command: 'watch' } as WorkerInitOptions);
      expect(watch).toHaveBeenCalledWith(
        expect.objectContaining({ onResult: expect.any(Function) }),
      );
      expect(restoreOutput).not.toHaveBeenCalled();

      await coreWorker.closeWatcher();
      expect(restoreOutput).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith('teardown failed\n');
      expect(onOutput).not.toHaveBeenCalled();
    });

    it('captures stdout/stderr without duplicating an outer interceptor', () => {
      const chunks: string[] = [];
      const raw: string[] = [];
      const createStream = (): Pick<NodeJS.WriteStream, 'write'> => ({
        write: ((chunk: string | Uint8Array) => {
          raw.push(String(chunk));
          return true;
        }) as NodeJS.WriteStream['write'],
      });
      const stdout = createStream();
      const stderr = createStream();
      const restore = interceptOutputStreams((chunk) => chunks.push(chunk), {
        stdout,
        stderr,
      });

      stdout.write('out\n');
      stderr.write(Buffer.from('err\n'));
      expect(chunks).toEqual(['out\n', 'err\n']);
      expect(raw).toEqual([]);

      // Outer interceptor (e.g. WindowRenderer) handles writes without passing through.
      const fallbackWrite = stdout.write;
      stdout.write = () => true;
      stdout.write('handled\n');
      expect(chunks).toEqual(['out\n', 'err\n']);

      restore();
      stdout.write = fallbackWrite;
      stdout.write('after\n');
      expect(chunks).toEqual(['out\n', 'err\n']);
      expect(raw).toEqual(['after\n']);
    });

    it('waits for watcher startup before terminating a canceled continuous run', async () => {
      const api = createApi();
      const order: string[] = [];
      const watcherStartup = Promise.withResolvers<{
        close(): Promise<void>;
      }>();
      const watcherStarted = Promise.withResolvers<void>();
      const coreWorker = new Worker();
      rs.spyOn(coreWorker as any, 'init').mockResolvedValue({
        command: 'watch',
        fileFilters: undefined,
        rstest: {
          watch: () => {
            watcherStarted.resolve();
            return watcherStartup.promise;
          },
        },
      });
      const worker = mockWorker(api, (data) => coreWorker.runTest(data));
      worker.closeWatcher.mockImplementation(() => coreWorker.closeWatcher());
      worker.$close.mockImplementation(() => {
        if ((worker as any).$closed) return;
        (worker as any).$closed = true;
        order.push('kill');
      });
      const { run, token, cancel } = createRunContext();
      const running = api.runTest({ run, token, continuous: true });
      await watcherStarted.promise;
      cancel();
      expect(worker.$close).not.toHaveBeenCalled();
      watcherStartup.resolve({
        close: async () => {
          order.push('teardown');
        },
      });
      await running;
      await expect.poll(() => worker.$close.mock.calls.length).toBe(1);
      expect(order).toEqual(['teardown', 'kill']);
    });

    it('ends an active continuous rerun TestRun when cancelled mid-cycle without onTestRunEnd', async () => {
      const api = createApi();
      const { failedItem, runningItem, reportFailureThenStart } =
        setupTwoCaseFile(
          api,
          '/workspace/interrupted.test.ts',
          'fails first',
          'waits',
        );

      let reporter!: TestRunReporter;
      const worker = {
        $close: rs.fn(),
        closeWatcher: rs.fn(async () => {}),
        runTest: rs.fn(async () => {
          await reporter.onTestRunStart();
          reporter.onWatchCycleEnd();
        }),
      };
      rs.spyOn(api, 'createChildProcess').mockImplementation(async (value) => {
        reporter = value!;
        return {
          worker,
          apiPath: '/rstest/api.js',
          rstestPath: '/rstest/index.js',
        } as any;
      });

      const rerun = {
        started: rs.fn(),
        passed: rs.fn(),
        failed: rs.fn(),
        skipped: rs.fn(),
        end: rs.fn(),
      };
      const { run, token, cancel } = createRunContext();
      await api.runTest({
        run,
        token,
        continuous: true,
        createTestRun: () => rerun as any,
      });

      // Second watch cycle reports a failure, starts the next case, and gets
      // interrupted by cancellation (watcher.close skips onTestRunEnd).
      await reporter.onTestRunStart();
      await reportFailureThenStart(reporter, 'failure before cancel');

      cancel();

      await expect.poll(() => rerun.end.mock.calls.length).toBe(1);
      expect(worker.closeWatcher).toHaveBeenCalledTimes(1);
      expect(worker.$close).toHaveBeenCalledTimes(1);
      expect(rerun.failed).toHaveBeenCalledTimes(1);
      expect(rerun.failed).toHaveBeenCalledWith(
        failedItem,
        [expect.objectContaining({ message: 'failure before cancel' })],
        1,
      );
      expect(rerun.started).toHaveBeenCalledWith(runningItem);
      expect(rerun.passed).not.toHaveBeenCalled();
      expect(rerun.skipped).not.toHaveBeenCalled();
    });

    it('skips spawning a worker when the run token is already cancelled', async () => {
      const api = createApi();
      const spawnSpy = rs.spyOn(api, 'createChildProcess');
      const { run, token, cancel } = createRunContext();
      cancel();

      await api.runTest({ run, token });

      expect(spawnSpy).not.toHaveBeenCalled();
    });

    it('closes the worker without starting runTest if cancelled while spawning', async () => {
      const api = createApi();
      const spawnDeferred = Promise.withResolvers<any>();
      rs.spyOn(api, 'createChildProcess').mockReturnValue(
        spawnDeferred.promise,
      );
      const worker = {
        $close: rs.fn(),
        closeWatcher: rs.fn(async () => {}),
        runTest: rs.fn(async () => {}),
      };
      const { run, token, cancel } = createRunContext();

      const running = api.runTest({ run, token });
      cancel();
      spawnDeferred.resolve({
        worker,
        apiPath: '/rstest/api.js',
        rstestPath: '/rstest/index.js',
      });
      await running;

      expect(worker.$close).toHaveBeenCalledTimes(1);
      expect(worker.runTest).not.toHaveBeenCalled();
    });
  });

  describe('Rstest public disposal and debug startup', () => {
    let root: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'rstest-public-api-'));
      writeCoreInstall(root);
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('waits for an active one-shot run before disposing the worker', async () => {
      const api = createApi();
      const {
        worker: coreWorker,
        order,
        started,
        finish,
      } = createInFlightOneShotWorker(true);
      const operation = coreWorker.runTest({} as WorkerInitOptions);
      const result = operation.then(
        () => 'resolved',
        () => 'rejected',
      );
      await started;
      const worker = {
        closeWatcher: rs.fn(() => coreWorker.closeWatcher()),
        $close: rs.fn(() => order.push('kill')),
      };
      (api as any).workers = new Set([worker]);
      const disposal = api.dispose();
      await new Promise<void>((resolve) => setTimeout(resolve));
      expect(worker.$close).not.toHaveBeenCalled();
      finish();
      await expect(result).resolves.toBe('rejected');
      await disposal;
      expect(order).toEqual(['teardown', 'kill']);
    });

    it('uses SIGKILL when graceful watcher teardown times out', async () => {
      rs.useFakeTimers();
      loggedWarnings.length = 0;
      const api = createApi(root);
      await api.createChildProcess();
      spawnedProcesses[0].respondToClose = false;
      const disposal = api.dispose();
      await rs.advanceTimersByTimeAsync(WATCHER_CLOSE_TIMEOUT_MS);
      await disposal;
      expect(spawnedProcesses[0].killSignals).toEqual(['SIGKILL']);
      expect(loggedWarnings).toContain(
        'Timed out waiting for the continuous test watcher to close; terminating the worker. Watcher teardown was skipped.',
      );
    });

    it('ends an active continuous rerun TestRun if the worker exits unexpectedly mid-cycle', async () => {
      const api = createApi(root);
      const rerun = { end: rs.fn() };
      const reporter = new TestRunReporter(
        {} as any,
        undefined,
        [],
        undefined,
        () => rerun as any,
      );
      await api.createChildProcess(reporter);
      await reporter.onTestRunStart();
      reporter.onWatchCycleEnd();
      await reporter.onTestRunStart();

      spawnedProcesses[0].emit('exit', 1, null);

      expect(rerun.end).toHaveBeenCalledTimes(1);
    });

    it('force-kills a hung one-shot run after timeout while keeping reported failures and unfinished cases', async () => {
      rs.useFakeTimers();
      const api = createApi(root);
      const {
        failedItem,
        runningItem: hungItem,
        reportFailureThenStart,
      } = setupTwoCaseFile(
        api,
        '/workspace/hung.test.ts',
        'fails first',
        'hangs',
      );

      let reporter!: TestRunReporter;
      const originalCreateChildProcess = api.createChildProcess.bind(api);
      rs.spyOn(api, 'createChildProcess').mockImplementation(
        async (value, ...rest) => {
          reporter = value!;
          return originalCreateChildProcess(value, ...rest);
        },
      );

      const { run, token, cancel } = createRunContext();
      run.started = rs.fn();
      run.passed = rs.fn();
      run.failed = rs.fn();
      run.skipped = rs.fn();

      const running = api.runTest({ run, token });
      await expect.poll(() => spawnedProcesses.length).toBe(1);
      spawnedProcesses[0].respondToClose = false;

      await reportFailureThenStart(reporter, 'failure before timeout');

      cancel();
      await rs.advanceTimersByTimeAsync(WATCHER_CLOSE_TIMEOUT_MS);
      await running;

      expect(spawnedProcesses[0].killSignals).toEqual(['SIGKILL']);
      expect(run.failed).toHaveBeenCalledTimes(1);
      expect(run.failed).toHaveBeenCalledWith(
        failedItem,
        [expect.objectContaining({ message: 'failure before timeout' })],
        1,
      );
      expect(run.started).toHaveBeenCalledWith(hungItem);
      expect(run.passed).not.toHaveBeenCalled();
      expect(run.skipped).not.toHaveBeenCalled();
    });

    it('settles disposal while debug launch is still pending', async () => {
      const attachment = Promise.withResolvers<boolean>();
      const started = Promise.withResolvers<void>();
      startDebugging = () => {
        started.resolve();
        return attachment.promise;
      };
      const api = createApi(root);
      const starting = api.createChildProcess(undefined, true);
      const rejected = expect(starting).rejects.toThrow(
        'Rstest debug worker stopped',
      );
      await started.promise;
      await api.dispose();
      await rejected;
      attachment.resolve(true);
      expect(runningWorkers.size).toBe(0);
    });

    it('preserves user settings in the debug launch configuration', async () => {
      settings.nodeExecArgs = ['--enable-source-maps'];
      settings.nodeEnv = {
        NODE_ENV: 'custom',
        SHARED: 'node',
        RSTEST: 'false',
      };
      settings.debugNodeEnv = { SHARED: 'debug', DEBUG_ONLY: 'yes' };
      settings.debugExclude = ['**/vendor/**'];
      settings.debugOutFiles = ['**/compiled/**/*.js'];
      let configuration!: vscode.DebugConfiguration;
      let socket!: net.Socket;
      const api = createApi(root);
      startDebugging = async (config) => {
        configuration = config;
        debugEvents.emit('start', { configuration });
        socket = net.connect(config.env[DEBUG_PIPE_ENV]);
        socket.on('error', (error) => {
          expect(error).toMatchObject({ code: 'ECONNRESET' });
        });
        socket.write(`${config.env[DEBUG_PIPE_TOKEN_ENV]}\n`);
        return true;
      };
      try {
        await api.createChildProcess(undefined, true);
        expect(configuration).toMatchObject({
          runtimeArgs: ['--enable-source-maps'],
          env: {
            NODE_ENV: 'custom',
            SHARED: 'debug',
            DEBUG_ONLY: 'yes',
            RSTEST: 'true',
          },
          pauseForSourceMap: true,
          skipFiles: ['**/vendor/**'],
          outFiles: ['**/compiled/**/*.js'],
        });
      } finally {
        socket?.destroy();
        await api.dispose();
      }
    });

    it.each(['wrong token', 'no token'])(
      'accepts the worker after a connection with %s',
      async (kind) => {
        const sockets: net.Socket[] = [];
        const received: (string | Buffer)[] = [];
        const api = createApi(root);
        startDebugging = async (configuration) => {
          debugEvents.emit('start', { configuration });
          const endpoint = configuration.env[DEBUG_PIPE_ENV];
          const secret = configuration.env[DEBUG_PIPE_TOKEN_ENV];
          expect(secret).toBeTruthy();
          expect(secret).not.toBe(configuration.rstestDebugId);
          const bad = net.connect(endpoint);
          bad.on('error', (error) => {
            expect(error).toMatchObject({ code: 'ECONNRESET' });
          });
          sockets.push(bad);
          bad.on('data', (data) => received.push(data));
          // events.once rejects on error, but the master may reset rejected peers.
          const closed = new Promise<void>((resolve) =>
            bad.once('close', () => resolve()),
          );
          if (kind === 'wrong token') bad.write(`wrong\n${secret}\n`);
          else bad.end();
          await closed;
          const idle = net.connect(endpoint);
          idle.on('error', (error) => {
            expect(error).toMatchObject({ code: 'ECONNRESET' });
          });
          sockets.push(idle);
          idle.on('data', (data) => received.push(data));
          await once(idle, 'connect');
          const good = net.connect(endpoint);
          good.on('error', (error) => {
            expect(error).toMatchObject({ code: 'ECONNRESET' });
          });
          sockets.push(good);
          good.write(`${secret}\n`);
          return true;
        };
        try {
          const { worker } = await api.createChildProcess(undefined, true);
          const message = once(sockets[2], 'data');
          const response = expect(worker.closeWatcher()).rejects.toThrow();
          const [data] = await message;
          expect(JSON.parse(data.toString())).toMatchObject({
            m: 'closeWatcher',
          });
          const idleClosed = new Promise<void>((resolve) =>
            sockets[1].once('close', () => resolve()),
          );
          await api.dispose();
          await idleClosed;
          await response;
          expect(received).toEqual([]);
        } finally {
          for (const socket of sockets) socket.destroy();
          await api.dispose();
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'uses a private /tmp socket when TMPDIR is too long in bytes',
      async () => {
        rs.spyOn(os, 'tmpdir').mockReturnValue(`/tmp/${'é'.repeat(50)}`);
        const api = createApi(root);
        let socket: net.Socket | undefined;
        startDebugging = async (configuration) => {
          const endpoint = configuration.env[DEBUG_PIPE_ENV];
          expect(path.dirname(path.dirname(endpoint))).toBe('/tmp');
          expect(fs.statSync(path.dirname(endpoint)).mode & 0o777).toBe(0o700);
          socket = net.connect(endpoint);
          socket.on('error', (error) => {
            expect(error).toMatchObject({ code: 'ECONNRESET' });
          });
          socket.write(`${configuration.env[DEBUG_PIPE_TOKEN_ENV]}\n`);
          return true;
        };
        try {
          await api.createChildProcess(undefined, true);
        } finally {
          socket?.destroy();
          await api.dispose();
        }
      },
    );

    it('cancels before the debug worker connects', async () => {
      const { token, cancel } = createRunContext();
      const started = Promise.withResolvers<void>();
      startDebugging = async (config) => {
        debugEvents.emit('start', { configuration: config });
        started.resolve();
        return true;
      };
      const api = createApi(root);
      const starting = api.createChildProcess(
        undefined,
        true,
        undefined,
        token,
      );
      const rejected = expect(starting).rejects.toThrow(
        'Rstest debug run cancelled',
      );
      await started.promise;
      cancel();
      await rejected;
      expect(stopDebugging).toHaveBeenCalledTimes(1);
      expect(runningWorkers.size).toBe(0);
    });

    it('reports a rejected launch without waiting for a connection', async () => {
      const { reporter, reported } = createStatusRecorder();
      status.bind(reporter);
      startDebugging = async () => false;
      await expect(
        createApi(root).createChildProcess(undefined, true),
      ).rejects.toThrow('Failed to launch Rstest debug worker');
      expect(reported.filter((state) => state.kind === 'crashed')).toEqual([
        {
          kind: 'crashed',
          detail: 'worker launch failed: Failed to launch Rstest debug worker',
        },
      ]);
      expect(runningWorkers.size).toBe(0);
      expect(debugEvents.listenerCount('start')).toBe(0);
      expect(debugEvents.listenerCount('end')).toBe(0);
    });

    it.each(['unexpected', 'cancelled', 'disposed', 'closed'])(
      'reports a crash only for an unexpected debug session end (%s)',
      async (ending) => {
        const { reporter, reported } = createStatusRecorder();
        status.bind(reporter);
        const { token, cancel } = createRunContext();
        const api = createApi(root);
        let socket: net.Socket | undefined;
        let configuration!: vscode.DebugConfiguration;
        startDebugging = async (config) => {
          configuration = config;
          debugEvents.emit('start', { configuration });
          socket = net.connect(config.env[DEBUG_PIPE_ENV]);
          socket.on('error', (error) => {
            expect(error).toMatchObject({ code: 'ECONNRESET' });
          });
          socket.write(`${config.env[DEBUG_PIPE_TOKEN_ENV]}\n`);
          return true;
        };
        try {
          const { worker } = await api.createChildProcess(
            undefined,
            true,
            undefined,
            token,
          );
          expect(status.hasFailed(`test://${root}`)).toBe(false);
          if (ending === 'cancelled') cancel();
          if (ending === 'disposed') await api.dispose();
          if (ending === 'closed') worker.$close();
          debugEvents.emit('end', { configuration });
          expect(status.hasFailed(`test://${root}`)).toBe(
            ending === 'unexpected',
          );
          expect(reported.filter((state) => state.kind === 'crashed')).toEqual(
            ending === 'unexpected'
              ? [
                  {
                    kind: 'crashed',
                    detail:
                      'worker exited unexpectedly: Rstest debug session ended',
                  },
                ]
              : [],
          );
        } finally {
          socket?.destroy();
          await api.dispose();
        }
      },
    );

    it('stops the session on worker exit and makes repeated RPC close harmless', async () => {
      let socket!: net.Socket;
      let endpoint!: string;
      startDebugging = async (configuration) => {
        debugEvents.emit('start', { configuration });
        endpoint = configuration.env[DEBUG_PIPE_ENV];
        socket = net.connect(endpoint);
        socket.on('error', (error) => {
          expect(error).toMatchObject({ code: 'ECONNRESET' });
        });
        socket.write(`${configuration.env[DEBUG_PIPE_TOKEN_ENV]}\n`);
        return true;
      };
      const { worker } = await createApi(root).createChildProcess(
        undefined,
        true,
      );
      const pending = expect(worker.closeWatcher()).rejects.toThrow();
      socket.destroy();
      await pending;
      worker.$close();
      worker.$close();
      expect(stopDebugging).toHaveBeenCalled();
      expect(runningWorkers.size).toBe(0);
      if (process.platform !== 'win32') {
        await expect
          .poll(() => fs.existsSync(path.dirname(endpoint)))
          .toBe(false);
      }
    });
  });
});
