import { pathToFileURL } from 'node:url';
import { connect } from 'node:net';
import { createBirpc } from 'birpc';
import { missingDependencyCauseOf } from '../../../shared/missingDependency';
import { SUPPORT_MATRIX } from '../../../shared/versionCheck';
import { normalizeTestRunStatus } from '../compat/rstestPre013';
import type { TestRunReporter } from '../testRunReporter';
import type { NormalizedConfigResult, WorkerInitOptions } from '../types';
import { retractForceColorIfDisabled } from '../shared/colorEnv';
import { rpcErrorCodec } from '../shared/rpc';
import {
  DEBUG_PIPE_ENV,
  DEBUG_PIPE_TOKEN_ENV,
  socketRpc,
} from '../shared/socketRpc';
import { logger } from './logger';
import { CoverageReporter, ProgressLogger, ProgressReporter } from './reporter';

type ActiveWatcher = { close(): Promise<void> };
type OutputStream = Pick<NodeJS.WriteStream, 'write'>;

// fix ESM import path issue on windows
// Only URLs with a scheme in: file, data, and node are supported by the default ESM loader.
const normalizeImportPath = (path: string) => pathToFileURL(path).toString();

// Fallback capture for `DefaultReporter` output when `@rstest/core` 1.0+
// skips `StatusRenderer`/`WindowRenderer` (its only consumer of the injected
// `ProgressLogger`, skipped whenever `determineAgent().isAgent` is true).
// Installed right before `createRstest()` so that when `WindowRenderer` *is*
// created (non-agent runs on 0.12.x and 1.0+), it wraps on top of this
// interceptor and handles all writes through `ProgressLogger` without calling
// through — avoiding duplicate output while leaving the worker environment
// untouched (`browser.headless`, user `nodeEnv`, and child processes).
export const interceptOutputStreams = (
  onChunk: (chunk: string) => void,
  streams: { stdout: OutputStream; stderr: OutputStream } = {
    stdout: process.stdout,
    stderr: process.stderr,
  },
): (() => void) => {
  let active = true;
  const patch = (stream: OutputStream) => {
    const original = stream.write;
    const wrapped: OutputStream['write'] = function (
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void,
    ) {
      if (!active) {
        return Reflect.apply(original, stream, [chunk, encodingOrCb, cb]);
      }
      const encoding =
        typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      const text =
        typeof chunk === 'string'
          ? chunk
          : Buffer.from(chunk).toString(encoding);
      if (text) onChunk(text);
      callback?.();
      return true;
    };
    stream.write = wrapped;
    return () => {
      if (stream.write === wrapped) {
        stream.write = original;
      }
    };
  };
  const restoreStdout = patch(streams.stdout);
  const restoreStderr = patch(streams.stderr);
  return () => {
    active = false;
    restoreStdout();
    restoreStderr();
  };
};

export class Worker {
  private activeOneShotRun?: Promise<void>;
  private watcher?: ActiveWatcher;
  private watcherClosePromise?: Promise<void>;
  private watcherStartupPromise?: Promise<ActiveWatcher>;
  private restoreWatchOutput?: () => void;

  private async init(
    {
      apiPath,
      configFilePath,
      fileFilters,
      rstestPath,
      command = 'run',
      ...overrideConfig
    }: WorkerInitOptions,
    { captureOutput = false }: { captureOutput?: boolean } = {},
  ) {
    const coreModule = (await import(
      normalizeImportPath(rstestPath)
    )) as typeof import('@rstest/core');
    const apiModule: Partial<typeof import('@rstest/core/api')> = await import(
      normalizeImportPath(apiPath)
    );
    if (typeof apiModule.createRstest !== 'function') {
      throw new Error(
        `@rstest/core at ${apiPath} does not export createRstest from "./api"; this extension requires @rstest/core ${SUPPORT_MATRIX['@rstest/core']}`,
      );
    }
    logger.debug('Loaded Rstest module');
    const { loadConfig, mergeRstestConfig } = coreModule;
    const { createRstest } = apiModule;

    const loaded = await loadConfig({ path: configFilePath });
    // The config may have set NO_COLOR just now — the CLI's own decision
    // point is also right after config load (adaptation #9, colorEnv.ts).
    retractForceColorIfDisabled(process.env);
    const config = mergeRstestConfig(loaded.content, {
      ...overrideConfig,
      reporters: [
        ['default', { logger: new ProgressLogger() }],
        new ProgressReporter(),
      ],
      coverage: {
        ...loaded.content.coverage,
        ...overrideConfig.coverage,
      },
    });
    const restoreOutput = captureOutput
      ? interceptOutputStreams((chunk) => masterApi.onOutput.asEvent(chunk))
      : undefined;
    try {
      const rstest = await createRstest({
        config: { content: config, filePath: loaded.filePath },
      });
      return { rstest, fileFilters, command, restoreOutput };
    } catch (error) {
      restoreOutput?.();
      throw error;
    }
  }

  public async getNormalizedConfig(
    options: WorkerInitOptions,
  ): Promise<NormalizedConfigResult> {
    // The core loads outside the classified region: a broken `@rstest/core`
    // install failing to import is the real error to report, not "the config
    // imports an uninstalled package". Once this import succeeds, `init()`'s
    // own import of the same path is served from the module cache.
    await import(normalizeImportPath(options.rstestPath));
    try {
      const { rstest } = await this.init(options);
      const { config } = rstest.context;
      return {
        ok: true,
        root: rstest.context.rootPath,
        include: config.include,
        exclude: config.exclude.patterns,
        // Sub-projects this config aggregates via `projects`. Empty for a leaf
        // config. The extension uses these to avoid registering a child config
        // as its own top-level project when a parent already covers it
        // (otherwise the same test files show up twice). A file-based child is
        // identified by its config file; inline children only have a root.
        // `null` (not `undefined`) so the fields survive the IPC JSON round-trip.
        childProjects: rstest.context.projects.map((project) => ({
          configFilePath: project.configFilePath ?? null,
          root: project.rootPath,
        })),
      };
    } catch (error) {
      // Classified here and not in the master: `code` does not survive the
      // IPC round-trip. Only this unprompted, per-config evaluation gets the
      // treatment — a run or list the user asked for reports its failure.
      const cause = missingDependencyCauseOf(error);
      if (cause !== undefined) return { ok: false, message: cause };
      throw error;
    }
  }

  public runTest(data: WorkerInitOptions): Promise<void> {
    const operation = this.executeTestRun(data);
    if (data.command === 'watch') return operation;
    this.activeOneShotRun = operation;
    const clear = () => {
      if (this.activeOneShotRun === operation)
        this.activeOneShotRun = undefined;
    };
    void operation.then(clear, clear);
    return operation;
  }

  private async executeTestRun(data: WorkerInitOptions): Promise<void> {
    logger.debug('Received runTest request', JSON.stringify(data, null, 2));
    let restoreOutput: (() => void) | undefined;
    try {
      const {
        rstest,
        fileFilters,
        command,
        restoreOutput: cleanupOutput,
      } = await this.init(
        {
          ...data,
          coverage: data.coverage?.enabled
            ? { ...data.coverage, reporters: [new CoverageReporter()] }
            : data.coverage,
        },
        { captureOutput: true },
      );
      restoreOutput = cleanupOutput;
      const runOptions: NonNullable<Parameters<typeof rstest.run>[0]> = {
        filters: fileFilters,
      };
      // Project configs receive operation options, not root config overrides.
      if (data.testNamePattern !== undefined) {
        runOptions.testNamePattern = data.testNamePattern;
      }
      if (command === 'watch') {
        const startup = rstest.watch({
          ...runOptions,
          onResult: () => {
            masterApi.onWatchCycleEnd.asEvent();
          },
        });
        this.watcherStartupPromise = startup;
        try {
          this.watcher = await startup;
          this.watcherClosePromise = undefined;
          // Hand off stream restoration to `closeWatcher()` once watch is live.
          this.restoreWatchOutput = restoreOutput;
          restoreOutput = undefined;
          logger.debug('Test run completed', { result: this.watcher });
          return;
        } finally {
          if (this.watcherStartupPromise === startup) {
            this.watcherStartupPromise = undefined;
          }
        }
      }
      const result = await rstest.run(runOptions);
      // COMPAT(rstest<0.13): remove normalizer when dropping pre-0.13 support
      // Normalize once, so every branch below reads the latest vocabulary.
      const runStatus = normalizeTestRunStatus(result.status);
      if (runStatus === 'error') {
        throw new Error(
          result.unhandledErrors.map((error) => error.message).join('\n\n'),
        );
      }
      if (
        runStatus === 'failed' &&
        result.summary.tests.failed === 0 &&
        result.summary.files.failed === 0
      ) {
        throw new Error(
          'Rstest run failed without test-level failures. Check for operation-level failures such as coverage report errors or unmet coverage thresholds.',
        );
      }
      // COMPAT(rstest<0.13): remove with the normalizer
      if (runStatus === undefined) {
        logger.warn('Unrecognized Rstest run status', result.status);
      }
      logger.debug('Test run completed', { result });
    } catch (error) {
      logger.error('Test run failed', error);
      throw error;
    } finally {
      restoreOutput?.();
    }
  }

  public async closeWatcher(): Promise<void> {
    if (this.activeOneShotRun) {
      try {
        await this.activeOneShotRun;
      } catch {
        // The runTest RPC owns reporting operation failures. Graceful shutdown
        // only waits for the run's executor and teardown to settle.
      }
    }
    let watcher = this.watcher;
    if (!watcher && this.watcherStartupPromise) {
      try {
        watcher = await this.watcherStartupPromise;
      } catch {
        return;
      }
    }
    if (!watcher) return;
    // Teardown errors must reach stderr even when the last watch run has ended.
    this.restoreWatchOutput?.();
    this.restoreWatchOutput = undefined;
    this.watcherClosePromise ??= watcher.close().finally(() => {
      this.watcher = undefined;
    });
    await this.watcherClosePromise;
  }

  public async listTests(data: WorkerInitOptions) {
    const { rstest, fileFilters } = await this.init({
      ...data,
      command: 'list',
    });
    const filterOptions = { filters: fileFilters };
    const declarations = await rstest.listTests({
      ...filterOptions,
      includeSuites: true,
      includeTaskLocation: true,
    });
    // A second call rebuilds the list engine, including planner/config/glob work.
    // Filtered refreshes are covered by the caller's requestedFiles seed.
    if (fileFilters) return declarations;
    const files = await rstest.listTests({ ...filterOptions, filesOnly: true });
    return [...files, ...declarations];
  }
}

const worker = new Worker();
// Consume before loading project code so pool children cannot inherit the
// master's RPC endpoint. js-debug's own environment is left untouched.
const debugEndpoint = process.env[DEBUG_PIPE_ENV];
const debugToken = process.env[DEBUG_PIPE_TOKEN_ENV];
delete process.env[DEBUG_PIPE_ENV];
delete process.env[DEBUG_PIPE_TOKEN_ENV];
const debugSocket = debugEndpoint ? connect(debugEndpoint) : undefined;
debugSocket?.write(`${debugToken}\n`);
export const masterApi = createBirpc<TestRunReporter, Worker>(worker, {
  ...(debugSocket
    ? socketRpc(debugSocket)
    : {
        post: (data: unknown) => process.send?.(data),
        on: (fn: (data: unknown) => void) => process.on('message', fn),
      }),
  bind: 'functions',
  ...rpcErrorCodec,
});

if (process.argv[1] === __filename) {
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = () => {
    // The master owns the 30-second grace period and uses SIGKILL if it expires.
    // Once SIGTERM arrives, wait for the same idempotent close instead of
    // truncating an in-flight teardown with a second one-second deadline.
    shutdownPromise ??= worker
      .closeWatcher()
      .catch((error) =>
        logger.error('Failed to close the active watcher', error),
      )
      .finally(() => process.exit());
  };
  process.once('disconnect', shutdown);
  debugSocket?.once('close', shutdown);
  debugSocket?.once('error', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
