import { expect, it, rs } from '@rstest/core';
import type {
  EslintPluginLintRequest,
  TypeServiceHostTransport,
} from '@rslint/core/eslint-plugin';
import { CancellationTokenSource } from 'vscode-jsonrpc/node';
import { PluginLintPool } from '../../../src/stacks/lint/worker/PluginLintPool';
import { WorkerLogger } from '../../../src/stacks/lint/worker/logger';

it('logs the full error once per failure episode and again after recovery then re-failure', async () => {
  const descriptors = [
    { configPath: '/project/rslint.config.mjs', configDirectory: '/project' },
  ];
  const logger = new WorkerLogger();
  const log = rs.spyOn(logger, 'error').mockImplementation(() => {});
  const error = new Error('plugin exploded\nfull stack detail');
  const createHost = rs.fn().mockRejectedValue(error);
  const pool = new PluginLintPool(logger, createHost);
  try {
    await pool.prepare(descriptors, 'same', 'initial');
    expect(pool.hostFailure).toBe('plugin exploded');
    await pool.commit('initial');
    await pool.prepare(descriptors, 'same', 'retry');
    expect(createHost).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toEqual([
      'Failed to initialize ESLint-plugin host',
      error,
    ]);
    await pool.abort('retry');
    createHost.mockResolvedValue({
      lint: async () => ({ results: [] }),
      shutdown: async () => {},
    });
    await pool.prepare(descriptors, 'same', 'fixed');
    await pool.commit('fixed');
    expect(pool.hostFailure).toBeUndefined();
    createHost.mockRejectedValue(error);
    await pool.prepare(descriptors, 'changed', 'broken-again');
    expect(log).toHaveBeenCalledTimes(2);
  } finally {
    await pool.dispose();
  }
});

it('preserves a failure across prepare abort and restores it after commit rollback', async () => {
  const descriptors = [
    { configPath: '/project/rslint.config.mjs', configDirectory: '/project' },
  ];
  const logger = new WorkerLogger();
  rs.spyOn(logger, 'error').mockImplementation(() => {});
  const createHost = rs.fn().mockRejectedValue(new Error('broken plugin'));
  const pool = new PluginLintPool(logger, createHost);
  try {
    await pool.prepare(descriptors, 'broken', 'initial');
    await pool.commit('initial');
    createHost.mockResolvedValue({
      lint: async () => ({ results: [] }),
      shutdown: async () => {},
    });
    await pool.prepare(descriptors, 'fixed', 'aborted');
    await pool.abort('aborted');
    expect(pool.hostFailure).toBe('broken plugin');
    await pool.prepare(descriptors, 'fixed', 'rolled-back');
    await pool.commit('rolled-back');
    expect(pool.hostFailure).toBeUndefined();
    await pool.abort('rolled-back');
    expect(pool.hostFailure).toBe('broken plugin');
    await pool.prepare([], 'empty', 'removed');
    await pool.commit('removed');
    expect(pool.hostFailure).toBeUndefined();
  } finally {
    await pool.dispose();
  }
});

const lintRequest = (
  generation: string,
  overrides?: Partial<EslintPluginLintRequest>,
): EslintPluginLintRequest => ({
  generation,
  files: [],
  rules: {},
  collectFixes: false,
  ...overrides,
});

it('forwards typeServiceTransport as the 4th host.lint argument and preserves request fields intact', async () => {
  const descriptors = [
    { configPath: '/project/rslint.config.mjs', configDirectory: '/project' },
  ];
  const lint = rs.fn(async (..._args: unknown[]) => ({ results: [] }));
  const pool = new PluginLintPool(new WorkerLogger(), async () => ({
    lint,
    shutdown: async () => {},
  }));
  const transport: TypeServiceHostTransport = async () => ({
    status: 'closed',
  });
  const tokenSource = new CancellationTokenSource();
  try {
    await pool.prepare(descriptors, 'typed', 'gen-1');
    await pool.commit('gen-1');

    const file = {
      path: '/project/src/index.ts',
      frame: 'AA==',
      typeServices: {
        session: 'session-1',
        binding: { generation: 1, sourceFileName: '/project/src/index.ts' },
      },
    };
    const request = lintRequest('gen-1', {
      files: [file],
      retiredTypeServices: ['session-0'],
    });

    await pool.lint(request, tokenSource.token, transport);

    expect(lint).toHaveBeenCalledTimes(1);
    const [
      receivedReq,
      receivedSignal,
      receivedAttachments,
      receivedTransport,
    ] = lint.mock.calls[0];
    expect(receivedReq).toBe(request);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedAttachments).toBeUndefined();
    expect(receivedTransport).toBe(transport);
  } finally {
    tokenSource.dispose();
    await pool.dispose();
  }
});

it('forwards retirement-only requests to an active host without short-circuiting', async () => {
  const descriptors = [
    { configPath: '/project/rslint.config.mjs', configDirectory: '/project' },
  ];
  const lint = rs.fn(async (..._args: unknown[]) => ({ results: [] }));
  const pool = new PluginLintPool(new WorkerLogger(), async () => ({
    lint,
    shutdown: async () => {},
  }));
  const transport: TypeServiceHostTransport = async () => ({
    status: 'closed',
  });
  try {
    await pool.prepare(descriptors, 'typed', 'gen-1');
    await pool.commit('gen-1');

    const retirementRequest = lintRequest('gen-1', {
      retiredTypeServices: ['session-1'],
    });

    const result = await pool.lint(retirementRequest, undefined, transport);
    expect(result).toEqual({ results: [] });
    expect(lint).toHaveBeenCalledTimes(1);
    expect(lint.mock.calls[0][0]).toBe(retirementRequest);
    expect(lint.mock.calls[0][3]).toBe(transport);
  } finally {
    await pool.dispose();
  }
});

it('returns empty results for late retirement-only requests on evicted or hostless generations', async () => {
  const descriptors = [
    { configPath: '/project/rslint.config.mjs', configDirectory: '/project' },
  ];
  const pool = new PluginLintPool(
    new WorkerLogger(),
    async () => ({
      lint: async () => ({ results: [] }),
      shutdown: async () => {},
    }),
    0,
  );
  try {
    // Keep gen-1 active while aborting gen-2 so gen-2 is evicted (!state)
    // and cannot accidentally fall back to activeState.
    await pool.prepare(descriptors, 'fp-1', 'gen-1');
    await pool.commit('gen-1');
    await pool.prepare(descriptors, 'fp-2', 'gen-2');
    await pool.abort('gen-2');

    // Evicted generation (!state): retirement-only succeeds cleanly.
    expect(
      await pool.lint(
        lintRequest('gen-2', { retiredTypeServices: ['session-2'] }),
      ),
    ).toEqual({ results: [] });

    // Non-retirement empty request on an unknown generation still throws.
    await expect(pool.lint(lintRequest('gen-2'))).rejects.toThrow(
      /unknown ESLint-plugin config generation/,
    );

    // Native-only generation (!state.host): retirement-only succeeds cleanly.
    await pool.prepare([], 'empty', 'gen-empty');
    await pool.commit('gen-empty');
    expect(
      await pool.lint(
        lintRequest('gen-empty', { retiredTypeServices: ['session-old'] }),
      ),
    ).toEqual({ results: [] });

    // Non-retirement request on a hostless generation still throws.
    await expect(pool.lint(lintRequest('gen-empty'))).rejects.toThrow(
      /without an activated plugin host/,
    );
  } finally {
    await pool.dispose();
  }
});
