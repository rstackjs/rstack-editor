// NOT ported from upstream — covers Test Explorer cancellation after an earlier
// case has already failed (issue #157). Verifies the two real mid-run
// interruption paths the editor worker observes:
//   1. Continuous watch rerun cancelled mid-cycle (`watcher.close()` interrupts
//      the executor and `@rstest/core` skips `onTestRunEnd`; `TestRunReporter`
//      must still end the rerun's `TestRun`).
//   2. Debug run cancelled while paused after a failing case, also verifying
//      multi-item cancellation skips remaining queued files.
import assert from 'node:assert';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vscode from 'vscode';
import {
  FIXTURES_ROOT,
  getRstestExports,
  getTestItemByLabels,
  waitFor,
} from './helpers';

const TEMP_TEST_FILE = path.resolve(
  FIXTURES_ROOT,
  'workspace-1/test/interrupted.test.ts',
);
const TEMP_TEST_URI = vscode.Uri.file(TEMP_TEST_FILE);

const PASSING_CYCLE_SOURCE = [
  "import { expect, it } from '@rstest/core';",
  '',
  "it('fails before cancellation', () => {",
  '  expect(1).toBe(1);',
  '});',
  "it('waits until cancelled', async () => {",
  '  expect(1).toBe(1);',
  '});',
  "it('never runs after cancellation', () => {",
  '  expect(1).toBe(1);',
  '});',
  '',
].join('\n');

const INTERRUPTED_WATCH_SOURCE = [
  "import { expect, it } from '@rstest/core';",
  '',
  "it('fails before cancellation', () => {",
  "  throw new Error('failure before cancellation');",
  '});',
  "it('waits until cancelled', async () => {",
  '  await new Promise<void>(() => {});',
  '});',
  "it('never runs after cancellation', () => {",
  '  expect(1).toBe(1);',
  '});',
  '',
].join('\n');

const INTERRUPTED_DEBUG_SOURCE = [
  "import { expect, it } from '@rstest/core';",
  '',
  "it('fails before cancellation', () => {",
  "  throw new Error('debug failure before cancellation');",
  '});',
  "it('pauses at breakpoint', () => {",
  '  const paused = 1;',
  '  expect(paused).toBe(1);',
  '});',
  "it('never runs after cancellation', () => {",
  '  expect(1).toBe(1);',
  '});',
  '',
].join('\n');

interface RecordedRun {
  ended: PromiseWithResolvers<void>;
  endCount: number;
  enqueuedItems: vscode.TestItem[];
  startedItems: vscode.TestItem[];
  passedItems: vscode.TestItem[];
  failedItems: vscode.TestItem[];
  failedMessages: vscode.TestMessage[];
  skippedItems: vscode.TestItem[];
  erroredItems: vscode.TestItem[];
}

const createRecordedRuns = () => {
  const runs: RecordedRun[] = [];
  const createMockRun = (): vscode.TestRun => {
    const record: RecordedRun = {
      ended: Promise.withResolvers<void>(),
      endCount: 0,
      enqueuedItems: [],
      startedItems: [],
      passedItems: [],
      failedItems: [],
      failedMessages: [],
      skippedItems: [],
      erroredItems: [],
    };
    runs.push(record);
    return {
      isPersisted: true,
      name: '',
      token: new vscode.CancellationTokenSource().token,
      onDidDispose: new vscode.EventEmitter<void>().event,
      addCoverage: () => {},
      appendOutput: () => {},
      end: () => {
        record.endCount += 1;
        record.ended.resolve();
      },
      enqueued: (test) => {
        record.enqueuedItems.push(test);
      },
      errored: (test) => {
        record.erroredItems.push(test);
      },
      failed: (test, message = []) => {
        record.failedItems.push(test);
        record.failedMessages.push(
          ...(Array.isArray(message) ? message : [message]),
        );
      },
      passed: (test) => {
        record.passedItems.push(test);
      },
      skipped: (test) => {
        record.skippedItems.push(test);
      },
      started: (test) => {
        record.startedItems.push(test);
      },
    };
  };
  return { runs, createMockRun };
};

const waitForTempTestFile = async (
  testController: vscode.TestController,
  expectedCaseLabels: string[],
) =>
  waitFor(
    () => {
      const fileItem = getTestItemByLabels(testController.items, [
        'test',
        'interrupted.test.ts',
      ]);
      for (const label of expectedCaseLabels) {
        getTestItemByLabels(fileItem.children, [label]);
      }
      return fileItem;
    },
    { timeoutMs: 30_000 },
  );

const removeTempTestFile = async (testController: vscode.TestController) => {
  await rm(TEMP_TEST_FILE, { force: true });
  await waitFor(
    () => {
      const testFolder = getTestItemByLabels(testController.items, ['test']);
      let present = false;
      testFolder.children.forEach((child) => {
        if (child.label === 'interrupted.test.ts') present = true;
      });
      assert.equal(
        present,
        false,
        'temporary interrupted.test.ts should be removed from the test tree',
      );
    },
    { timeoutMs: 20_000 },
  );
};

suite('Interrupted Test Runs', () => {
  test('cancelling a continuous rerun after a failure ends the TestRun and keeps partial state', async () => {
    const api = await getRstestExports();
    const cancellation = new vscode.CancellationTokenSource();
    try {
      await writeFile(TEMP_TEST_FILE, PASSING_CYCLE_SOURCE);
      const fileItem = await waitForTempTestFile(api.testController, [
        'fails before cancellation',
        'waits until cancelled',
        'never runs after cancellation',
      ]);

      const { runs, createMockRun } = createRecordedRuns();
      await api.startTestRun(
        new vscode.TestRunRequest([fileItem], undefined, api.runProfile, true),
        cancellation.token,
        false,
        createMockRun,
      );
      await runs[0].ended.promise;
      assert.equal(runs[0].failedItems.length, 0);

      // Trigger a second watch cycle that fails case 1, blocks in case 2, and
      // never reaches case 3.
      await writeFile(TEMP_TEST_FILE, INTERRUPTED_WATCH_SOURCE);

      await waitFor(
        () => {
          assert.ok(runs.length >= 2, 'watch rerun should open a new TestRun');
          const rerun = runs[1];
          assert.ok(
            rerun.failedItems.some(
              (item) => item.label === 'fails before cancellation',
            ),
            'first case failure should be reported before cancellation',
          );
          assert.ok(
            rerun.startedItems.some(
              (item) => item.label === 'waits until cancelled',
            ),
            'second case should be in flight before cancellation',
          );
        },
        { timeoutMs: 30_000 },
      );

      cancellation.cancel();

      // Must settle well below the 30s SIGKILL fallback, proving watcher.close()
      // interrupted the rerun and TestRunReporter ended the owned TestRun.
      const rerun = runs[1];
      await waitFor(() => assert.equal(rerun.endCount, 1), {
        timeoutMs: 20_000,
      });

      assert.deepStrictEqual(
        rerun.failedItems.map((item) => item.label),
        ['fails before cancellation'],
      );
      assert.ok(
        rerun.failedMessages.some((message) =>
          String(message.message).includes('failure before cancellation'),
        ),
        'recorded failure message should remain visible',
      );
      assert.deepStrictEqual(rerun.passedItems, []);
      assert.deepStrictEqual(rerun.skippedItems, []);
      assert.deepStrictEqual(rerun.erroredItems, []);
      assert.ok(
        !rerun.startedItems.some(
          (item) => item.label === 'never runs after cancellation',
        ),
        'third case should not have started',
      );

      const diagnostics = vscode.languages.getDiagnostics(TEMP_TEST_URI);
      assert.ok(
        diagnostics.some(
          (diagnostic) =>
            diagnostic.source === 'rstest' &&
            diagnostic.message.includes('failure before cancellation'),
        ),
        'failure diagnostic should remain published after cancellation',
      );

      const currentFileItem = getTestItemByLabels(api.testController.items, [
        'test',
        'interrupted.test.ts',
      ]);
      await vscode.env.clipboard.writeText('');
      await vscode.commands.executeCommand(
        'rstack.rstest.copyTestItemErrors',
        currentFileItem,
      );
      assert.match(
        await vscode.env.clipboard.readText(),
        /failure before cancellation/,
      );
    } finally {
      cancellation.cancel();
      cancellation.dispose();
      await removeTempTestFile(api.testController);
    }
  });

  test('cancelling a debug run after a failure keeps the failure and leaves remaining cases and files unfinished', async () => {
    const api = await getRstestExports();
    const cancellation = new vscode.CancellationTokenSource();
    const sessions = new Map<string, vscode.DebugSession>();
    const disposables: vscode.Disposable[] = [];
    const breakpoint = new vscode.SourceBreakpoint(
      new vscode.Location(TEMP_TEST_URI, new vscode.Position(6, 0)),
    );
    let stopped = false;
    let ended = false;
    const enqueuedItems: vscode.TestItem[] = [];
    const startedItems: vscode.TestItem[] = [];
    const passedItems: vscode.TestItem[] = [];
    const failedItems: vscode.TestItem[] = [];
    const failedMessages: vscode.TestMessage[] = [];
    const skippedItems: vscode.TestItem[] = [];
    const erroredItems: vscode.TestItem[] = [];

    try {
      await writeFile(TEMP_TEST_FILE, INTERRUPTED_DEBUG_SOURCE);
      const fileItem = await waitForTempTestFile(api.testController, [
        'fails before cancellation',
        'pauses at breakpoint',
        'never runs after cancellation',
      ]);
      const indexFileItem = await waitFor(() =>
        getTestItemByLabels(api.testController.items, [
          'test',
          'index.test.ts',
        ]),
      );

      disposables.push(
        vscode.debug.onDidStartDebugSession((session) => {
          sessions.set(session.id, session);
        }),
        vscode.debug.onDidTerminateDebugSession((session) => {
          sessions.delete(session.id);
        }),
        vscode.debug.registerDebugAdapterTrackerFactory('*', {
          createDebugAdapterTracker: () => ({
            onDidSendMessage: (message) => {
              if (
                message.type === 'event' &&
                message.event === 'stopped' &&
                message.body.reason === 'breakpoint'
              ) {
                stopped = true;
              }
            },
          }),
        }),
      );
      vscode.debug.addBreakpoints([breakpoint]);

      const running = api.startTestRun(
        new vscode.TestRunRequest(
          [fileItem, indexFileItem],
          undefined,
          api.debugProfile,
        ),
        cancellation.token,
        false,
        (runRequest) => {
          const run = api.testController.createTestRun(runRequest);
          const originalEnqueued = run.enqueued.bind(run);
          const originalStarted = run.started.bind(run);
          const originalPassed = run.passed.bind(run);
          const originalFailed = run.failed.bind(run);
          const originalSkipped = run.skipped.bind(run);
          const originalErrored = run.errored.bind(run);
          const originalEnd = run.end.bind(run);
          run.enqueued = (test) => {
            enqueuedItems.push(test);
            originalEnqueued(test);
          };
          run.started = (test) => {
            startedItems.push(test);
            originalStarted(test);
          };
          run.passed = (test, duration) => {
            passedItems.push(test);
            originalPassed(test, duration);
          };
          run.failed = (test, message, duration) => {
            failedItems.push(test);
            failedMessages.push(
              ...(Array.isArray(message) ? message : [message]),
            );
            originalFailed(test, message, duration);
          };
          run.skipped = (test) => {
            skippedItems.push(test);
            originalSkipped(test);
          };
          run.errored = (test, message, duration) => {
            erroredItems.push(test);
            originalErrored(test, message, duration);
          };
          run.end = () => {
            ended = true;
            originalEnd();
          };
          return run;
        },
      );

      await waitFor(
        () => {
          assert.ok(stopped, 'debugger should pause at the second case');
          assert.ok(
            failedItems.some(
              (item) => item.label === 'fails before cancellation',
            ),
            'first case failure should be reported before cancellation',
          );
        },
        { timeoutMs: 60_000 },
      );

      cancellation.cancel();

      await waitFor(
        () => {
          assert.equal(ended, true, 'TestRun must end after cancellation');
          assert.equal(sessions.size, 0, 'all debug sessions must terminate');
        },
        { timeoutMs: 60_000 },
      );
      await running;

      assert.deepStrictEqual(
        failedItems.map((item) => item.label),
        ['fails before cancellation'],
      );
      assert.ok(
        failedMessages.some((message) =>
          String(message.message).includes('debug failure before cancellation'),
        ),
        'recorded failure message should remain visible',
      );
      assert.deepStrictEqual(passedItems, []);
      assert.deepStrictEqual(skippedItems, []);
      assert.deepStrictEqual(erroredItems, []);
      assert.ok(
        startedItems.some((item) => item.label === 'pauses at breakpoint'),
        'paused case should remain in its started (unfinished) state',
      );
      assert.ok(
        !startedItems.some(
          (item) => item.label === 'never runs after cancellation',
        ),
        'subsequent case in the same file should remain unfinished',
      );
      assert.ok(
        enqueuedItems.includes(indexFileItem),
        'second file should have been enqueued',
      );
      assert.ok(
        !startedItems.includes(indexFileItem),
        'second queued file should not start after cancellation',
      );

      const diagnostics = vscode.languages.getDiagnostics(TEMP_TEST_URI);
      assert.ok(
        diagnostics.some(
          (diagnostic) =>
            diagnostic.source === 'rstest' &&
            diagnostic.message.includes('debug failure before cancellation'),
        ),
        'failure diagnostic should remain published after debug cancellation',
      );

      await vscode.env.clipboard.writeText('');
      await vscode.commands.executeCommand(
        'rstack.rstest.copyTestItemErrors',
        fileItem,
      );
      assert.match(
        await vscode.env.clipboard.readText(),
        /debug failure before cancellation/,
      );
    } finally {
      cancellation.cancel();
      vscode.debug.removeBreakpoints([breakpoint]);
      await Promise.all(
        [...sessions.values()].map((session) =>
          vscode.debug.stopDebugging(session),
        ),
      );
      for (const disposable of disposables) disposable.dispose();
      cancellation.dispose();
      await removeTempTestFile(api.testController);
    }
  });
});
