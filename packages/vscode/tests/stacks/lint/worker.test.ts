import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, rs } from '@rstest/core';
import {
  CONFIG_DISCOVERY_PROTOCOL_VERSION,
  ConfigModuleHost,
  type ConfigModuleActivationPlan,
  type LoadConfigsRequest,
  type LoadConfigsResponse,
} from '@rslint/core/config-loader';
import { createMessageConnection, NullLogger } from 'vscode-jsonrpc/node';
import {
  LINT_WORKER_USAGE,
  parseWorkerArgs,
  stampConfigRefresh,
} from '../../../src/stacks/lint/worker/cli';
import {
  LspConfigTransactionAdapter,
  withProcessExitAsThrow,
} from '../../../src/stacks/lint/worker/ConfigTransactionAdapter';
import {
  CONFIG_DEPENDENCY_STATUS_NOTIFICATION,
  CONFIG_PROCESS_EXIT_CODE,
  type ConfigDependencyStatusNotification,
} from '../../../src/stacks/lint/worker/configDependencyProtocol';
import {
  createTypeServiceTransport,
  registerEditorProxy,
} from '../../../src/stacks/lint/worker/index';

const fakeGoSource = String.raw`
let buffer = Buffer.alloc(0);

function send(message) {
  const body = JSON.stringify(message);
  process.stdout.write(
    'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body,
  );
}

function handle(message) {
  if (message.method === 'exit') {
    process.exit(0);
  }
  if (message.id === undefined) return;
  const hasParams = Object.prototype.hasOwnProperty.call(message, 'params');
  if (
    message.method === 'rslint/configRefresh' &&
    ['reject', 'changed'].includes(message.params?.reason)
  ) {
    send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32603, message: message.params.reason === 'changed'
        ? 'config changed while loading' : 'refresh rejected' },
    });
    return;
  }
  send({
    jsonrpc: '2.0',
    id: message.id,
    result: {
      method: message.method,
      hasParams,
      ...(hasParams ? { params: message.params } : {}),
    },
  });
}

function readMessages() {
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString('ascii');
    const match = /Content-Length: (\d+)/i.exec(header);
    if (!match) process.exit(2);
    const contentLength = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + contentLength;
    if (buffer.length < bodyEnd) return;
    const body = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
    buffer = buffer.subarray(bodyEnd);
    handle(JSON.parse(body));
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  readMessages();
});
`;

const pluginLintPool = {
  prepare: async () => true,
  commit: async () => true,
  abort: async () => undefined,
};

describe('lint worker CLI', () => {
  it('accepts only absolute core and optional config paths', () => {
    const coreDir = path.resolve('/project/node_modules/@rslint/core');
    const configPath = path.resolve(
      '/project/node_modules/rstack/dist/config.js',
    );
    expect(parseWorkerArgs(['--lsp', '--core', coreDir])).toEqual({ coreDir });
    expect(
      parseWorkerArgs(['--lsp', '--core', coreDir, '--config', configPath]),
    ).toEqual({ coreDir, configPath });
  });

  it('rejects unknown, missing and relative arguments', () => {
    for (const args of [
      [],
      ['--core', '/core', '--lsp'],
      ['--lsp', '--core', './core'],
      ['--lsp', '--core', '/core', '--other', '/config'],
    ]) {
      expect(() => parseWorkerArgs(args)).toThrow();
    }
    expect(LINT_WORKER_USAGE).toContain('--lsp --core');
  });
});

describe('lint worker config refresh', () => {
  it('stamps the core protocol and pins the explicit shim on every refresh', () => {
    const configPath = path.resolve('/project/rslintConfig.js');
    for (const reason of ['initial', 'config-change', 'dependency-change']) {
      expect(stampConfigRefresh({ reason }, 2, configPath)).toEqual({
        protocolVersion: 2,
        reason,
        configPath,
      });
    }
  });

  it('leaves native discovery without an explicit config path', () => {
    expect(stampConfigRefresh({ reason: 'initial' }, 2)).toEqual({
      protocolVersion: 2,
      reason: 'initial',
    });
  });

  it('stamps requests sent to the server and preserves parameterless messages', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-worker-go-'));
    const stubPath = path.join(directory, 'fake-go.cjs');
    fs.writeFileSync(stubPath, fakeGoSource);
    const child = spawn(process.execPath, [stubPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const childClosed = new Promise<number | null>((resolve) => {
      child.once('close', resolve);
    });
    const editorToWorker = new PassThrough();
    const workerToEditor = new PassThrough();
    const editorConnection = createMessageConnection(
      workerToEditor,
      editorToWorker,
      NullLogger,
    );
    const workerConnection = createMessageConnection(
      editorToWorker,
      workerToEditor,
      NullLogger,
    );
    const goConnection = createMessageConnection(
      child.stdout,
      child.stdin,
      NullLogger,
    );
    const configPath = path.resolve('/project/rslintConfig.js');
    const observedReasons: unknown[] = [];
    const notificationFailure = {
      configPath: '/project/rslint.config.mjs',
      cause: "Cannot find package 'missing'",
    };
    const notifications: ConfigDependencyStatusNotification[] = [];
    let activeFailure:
      { readonly configPath: string; readonly cause: string } | undefined =
      notificationFailure;

    try {
      registerEditorProxy(workerConnection, goConnection, {
        protocolVersion: 2,
        configPath,
        takeConfigStatus: () => {
          const failure = activeFailure;
          activeFailure = undefined;
          if (failure !== undefined)
            return { kind: 'missing' as const, failure };
          return { kind: 'ok' as const };
        },
        observeRefresh: (reason) => observedReasons.push(reason),
        requestStop: () => undefined,
      });
      editorConnection.onNotification(
        CONFIG_DEPENDENCY_STATUS_NOTIFICATION,
        (notification: ConfigDependencyStatusNotification) => {
          notifications.push(notification);
        },
      );
      goConnection.listen();
      workerConnection.listen();
      editorConnection.listen();

      const refresh = await editorConnection.sendRequest<{
        readonly method: string;
        readonly hasParams: boolean;
        readonly params: Record<string, unknown>;
      }>('rslint/configRefresh', { reason: 'config-change' });
      expect(refresh).toEqual({
        method: 'rslint/configRefresh',
        hasParams: true,
        params: {
          protocolVersion: 2,
          reason: 'config-change',
          configPath,
        },
      });
      expect(observedReasons).toEqual(['config-change']);
      expect(notifications).toEqual([
        { kind: 'missing', failure: notificationFailure },
      ]);

      await expect(
        editorConnection.sendRequest('rslint/configRefresh', {
          reason: 'reject',
        }),
      ).rejects.toThrow('refresh rejected');
      expect(observedReasons).toEqual(['config-change', 'reject']);
      expect(notifications).toEqual([
        { kind: 'missing', failure: notificationFailure },
        { kind: 'error', message: 'refresh rejected' },
      ]);

      activeFailure = notificationFailure;
      await expect(
        editorConnection.sendRequest('rslint/configRefresh', {
          reason: 'changed',
        }),
      ).rejects.toThrow('config changed while loading');
      expect(notifications).toHaveLength(2);

      await editorConnection.sendRequest('rslint/configRefresh', {
        reason: 'initial',
      });
      expect(notifications.at(-1)).toEqual({ kind: 'ok' });

      const shutdown = await editorConnection.sendRequest<{
        readonly method: string;
        readonly hasParams: boolean;
      }>('shutdown');
      expect(shutdown).toEqual({ method: 'shutdown', hasParams: false });

      await editorConnection.sendNotification('exit');
      expect(await childClosed).toBe(0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await childClosed;
      }
      editorConnection.dispose();
      workerConnection.dispose();
      goConnection.dispose();
      editorToWorker.destroy();
      workerToEditor.destroy();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('lint worker config dependency classification', () => {
  it('prefers a real candidate error over a missing dependency in the same refresh', async () => {
    let missing: { configPath: string; cause: string } | undefined;
    let configError: string | undefined;
    const observer = {
      report: (failure: NonNullable<typeof missing>) => {
        missing = failure;
      },
      reportUnconfigured: () => {
        throw new Error('unexpected unconfigured verdict');
      },
      reportError: (message: string) => {
        configError ??= message;
      },
    };
    const adapter = new LspConfigTransactionAdapter(
      {
        loadConfigs: async () => ({
          transactionId: 'mixed',
          results: [
            {
              id: 'missing',
              status: 'failed' as const,
              error: {
                code: 'ERR_MODULE_NOT_FOUND',
                message: "Cannot find package 'absent'",
              },
            },
            {
              id: 'broken',
              status: 'failed' as const,
              error: {
                code: 'SyntaxError',
                message: 'SyntaxError: Unexpected token\n    at config.ts:1',
              },
            },
          ],
        }),
        activateConfigs: async () => {
          throw new Error('unused');
        },
        deleteSession: () => true,
      },
      pluginLintPool,
      () => 'fingerprint',
      3,
      observer,
    );
    const notifications: unknown[] = [];
    let refresh!: (method: string, params: unknown) => Promise<unknown>;
    const options = {
      protocolVersion: 3,
      takeConfigStatus: () =>
        configError !== undefined
          ? { kind: 'error' as const, message: configError }
          : missing !== undefined
            ? { kind: 'missing' as const, failure: missing }
            : { kind: 'ok' as const },
      observeRefresh() {},
      requestStop() {},
    };
    registerEditorProxy(
      {
        onRequest: (handler: typeof refresh) => {
          refresh = handler;
        },
        onNotification() {},
        sendNotification: async (_method: string, value: unknown) => {
          notifications.push(value);
        },
      } as never,
      {
        sendRequest: async () => {
          await adapter.loadConfigs({
            protocolVersion: 3,
            transactionId: 'mixed',
            loadMode: 'fresh',
            candidates: ['missing', 'broken'].map((id) => ({
              id,
              configPath: `/project/${id}.config.ts`,
              configDirectory: '/project',
            })),
          });
          throw new Error('config refresh failed');
        },
      } as never,
      options,
    );
    await expect(
      refresh('rslint/configRefresh', { reason: 'initial' }),
    ).rejects.toThrow('config refresh failed');
    expect(notifications).toEqual([
      { kind: 'error', message: 'SyntaxError: Unexpected token' },
    ]);
  });

  it('reports and truncates only the first classified failed candidate', async () => {
    const firstMessage =
      "Cannot find module 'first-missing'\nRequire stack:\n- /project/first.config.cjs";
    const secondMessage =
      "Cannot find package 'second-missing' imported from /project/second.config.mjs";
    const host = {
      loadConfigs: async (): Promise<LoadConfigsResponse> => ({
        transactionId: 'transaction',
        results: [
          {
            id: 'first',
            status: 'failed',
            error: { code: 'MODULE_NOT_FOUND', message: firstMessage },
          },
          {
            id: 'second',
            status: 'failed',
            error: { code: 'ERR_MODULE_NOT_FOUND', message: secondMessage },
          },
        ],
      }),
      activateConfigs: async () => {
        throw new Error('not used');
      },
      deleteSession: () => true,
    };
    const failures: Array<{ configPath: string; cause: string }> = [];
    const adapter = new LspConfigTransactionAdapter(
      host,
      pluginLintPool,
      (_plan: ConfigModuleActivationPlan) => 'fingerprint',
      3,
      {
        report: (failure) => failures.push(failure),
        reportUnconfigured: () => {
          throw new Error('unexpected unconfigured verdict');
        },
        reportError: () => {
          throw new Error('unexpected config error');
        },
      },
    );
    const request: LoadConfigsRequest = {
      protocolVersion: 3,
      transactionId: 'transaction',
      loadMode: 'cached',
      candidates: [
        {
          id: 'first',
          configPath: '/project/first.config.cjs',
          configDirectory: '/project',
        },
        {
          id: 'second',
          configPath: '/project/second.config.mjs',
          configDirectory: '/project',
        },
      ],
    };

    const response = await adapter.loadConfigs(request);

    expect(failures).toEqual([
      {
        configPath: '/project/first.config.cjs',
        cause: "Cannot find module 'first-missing'",
      },
    ]);
    expect(response.results).toEqual([
      {
        id: 'first',
        status: 'failed',
        error: {
          code: 'MODULE_NOT_FOUND',
          message: "Cannot find module 'first-missing'",
        },
      },
      {
        id: 'second',
        status: 'failed',
        error: { code: 'ERR_MODULE_NOT_FOUND', message: secondMessage },
      },
    ]);
  });

  it('leaves an unclassified failed result untouched', async () => {
    const response: LoadConfigsResponse = {
      transactionId: 'transaction',
      results: [
        {
          id: 'config',
          status: 'failed',
          error: {
            code: 'ERR_MODULE_NOT_FOUND',
            message: "Cannot find package './relative.js'",
          },
        },
      ],
    };
    const failures: Array<{ configPath: string; cause: string }> = [];
    const adapter = new LspConfigTransactionAdapter(
      {
        loadConfigs: async () => response,
        activateConfigs: async () => {
          throw new Error('not used');
        },
        deleteSession: () => true,
      },
      pluginLintPool,
      () => 'fingerprint',
      3,
      {
        report: (failure) => failures.push(failure),
        reportUnconfigured: () => {
          throw new Error('unexpected unconfigured verdict');
        },
        reportError: (message) =>
          expect(message).toBe("Cannot find package './relative.js'"),
      },
    );

    const result = await adapter.loadConfigs({
      protocolVersion: 3,
      transactionId: 'transaction',
      loadMode: 'cached',
      candidates: [
        {
          id: 'config',
          configPath: '/project/rslint.config.mjs',
          configDirectory: '/project',
        },
      ],
    });

    expect(result).toEqual(response);
    expect(failures).toEqual([]);
  });
});

describe('lint worker bridged shim refusal (#93)', () => {
  const shimPath = path.resolve(
    '/project/node_modules/rstack/dist/rslintConfig.js',
  );
  const loadRequest = (transactionId: string): LoadConfigsRequest => ({
    protocolVersion: CONFIG_DISCOVERY_PROTOCOL_VERSION,
    transactionId,
    loadMode: 'fresh',
    candidates: [
      {
        id: 'shim',
        configPath: shimPath,
        configDirectory: path.dirname(shimPath),
      },
    ],
  });
  const realExit = (code?: number | string | null): never => {
    throw new Error(`the real exit ran with ${String(code)}`);
  };

  it('turns process.exit during a bridged load into an unconfigured verdict', async () => {
    const seam = { exit: realExit };
    let unconfigured = 0;
    // The real ConfigModuleHost: proves its error payload keeps the tag.
    const host = new ConfigModuleHost({
      readSource: async () => new TextEncoder().encode('export default []'),
      loadFresh: withProcessExitAsThrow(async () => seam.exit(1), seam),
    });
    const adapter = new LspConfigTransactionAdapter(
      host,
      pluginLintPool,
      () => 'fingerprint',
      CONFIG_DISCOVERY_PROTOCOL_VERSION,
      {
        report: () => {
          throw new Error('unexpected missing dependency');
        },
        reportUnconfigured: () => {
          unconfigured++;
        },
        reportError: () => {
          throw new Error('unexpected config error');
        },
      },
    );

    const response = await adapter.loadConfigs(loadRequest('refused'));

    expect(response.results).toEqual([
      {
        id: 'shim',
        status: 'failed',
        error: {
          code: CONFIG_PROCESS_EXIT_CODE,
          message: 'config load called process.exit(1)',
        },
      },
    ]);
    expect(unconfigured).toBe(1);
    expect(seam.exit).toBe(realExit);
    adapter.dispose();
  });

  it('keeps the interception until the last overlapping load settles', async () => {
    const seam = { exit: realExit };
    const gates = new Map<string, PromiseWithResolvers<void>>();
    const load = withProcessExitAsThrow(async (configPath) => {
      const gate = Promise.withResolvers<void>();
      gates.set(configPath, gate);
      await gate.promise;
    }, seam);

    const first = load('/first');
    const second = load('/second');
    await rs.waitUntil(() => gates.size === 2);
    expect(seam.exit).not.toBe(realExit);
    gates.get('/first')?.resolve();
    await first;
    expect(() => seam.exit(1)).toThrow('config load called process.exit(1)');
    gates.get('/second')?.resolve();
    await second;
    expect(seam.exit).toBe(realExit);
  });
});

describe('lint worker typeService transport', () => {
  function createConnectionPair() {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const client = createMessageConnection(
      serverToClient,
      clientToServer,
      NullLogger,
    );
    const server = createMessageConnection(
      clientToServer,
      serverToClient,
      NullLogger,
    );
    return {
      client,
      server,
      dispose() {
        client.dispose();
        server.dispose();
        clientToServer.destroy();
        serverToClient.destroy();
      },
    };
  }

  it('forwards rslint/typeService requests and returns responses verbatim', async () => {
    const pair = createConnectionPair();
    const received: unknown[] = [];
    try {
      pair.server.onRequest('rslint/typeService', (params: unknown) => {
        received.push(params);
        if (received.length === 1) {
          return { packets: ['AQID'] };
        }
        return { status: 'closed' };
      });
      pair.server.listen();
      pair.client.listen();

      const transport = createTypeServiceTransport(pair.client);
      const firstRequest = {
        session: 'session-1',
        generation: 1,
        open: true,
        projection: '/project/src/index.ts',
      };
      const controller = new AbortController();
      const firstResponse = await transport(firstRequest, controller.signal);
      expect(firstResponse).toEqual({ packets: ['AQID'] });

      // Calling without a signal also works and returns failure statuses verbatim.
      const secondRequest = {
        session: 'session-1',
        generation: 1,
      };
      const secondResponse = await transport(secondRequest);
      expect(secondResponse).toEqual({ status: 'closed' });

      expect(received).toEqual([firstRequest, secondRequest]);

      // Aborting after settlement is a no-op (listener was cleaned up).
      controller.abort();
    } finally {
      pair.dispose();
    }
  });

  it('propagates AbortSignal cancellation to Go via JSON-RPC $/cancelRequest', async () => {
    const pair = createConnectionPair();
    const requestReceived = Promise.withResolvers<void>();
    const cancellationObserved = Promise.withResolvers<void>();
    try {
      pair.server.onRequest(
        'rslint/typeService',
        (_params: unknown, token) =>
          new Promise((resolve) => {
            requestReceived.resolve();
            token.onCancellationRequested(() => {
              cancellationObserved.resolve();
              resolve({ status: 'cancelled' });
            });
          }),
      );
      pair.server.listen();
      pair.client.listen();

      const transport = createTypeServiceTransport(pair.client);
      const controller = new AbortController();
      const pending = transport(
        { session: 'session-1', generation: 1, open: true },
        controller.signal,
      );

      await requestReceived.promise;
      controller.abort();
      await cancellationObserved.promise;

      expect(await pending).toEqual({ status: 'cancelled' });
    } finally {
      pair.dispose();
    }
  });

  it('short-circuits a pre-aborted AbortSignal without sending a request', async () => {
    const sendRequest = rs.fn();
    const transport = createTypeServiceTransport({
      sendRequest: sendRequest as never,
    });
    const controller = new AbortController();
    controller.abort();

    const response = await transport(
      { session: 'session-1', generation: 1, open: true },
      controller.signal,
    );

    expect(response).toEqual({ status: 'cancelled' });
    expect(sendRequest).not.toHaveBeenCalled();
  });
});
