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
  type RstestExports,
  waitFor,
} from './helpers';

const TEMP_TEST_FILE = path.resolve(
  FIXTURES_ROOT,
  'workspace-1/test/interrupted.test.ts',
);
const TEMP_TEST_URI = vscode.Uri.file(TEMP_TEST_FILE);

const PASSING_CYCLE_SOURCE = `import { expect, it } from '@rstest/core';

it('fails before cancellation', () => {
  expect(1).toBe(1);
});
it('waits until cancelled', async () => {
  expect(1).toBe(1);
});
it('never runs after cancellation', () => {
  expect(1).toBe(1);
});
`;

const INTERRUPTED_WATCH_SOURCE = `import { expect, it } from '@rstest/core';

it('fails before cancellation', () => {
  throw new Error('failure before cancellation');
});
it('waits until cancelled', async () => {
  await new Promise<void>(() => {});
});
it('never runs after cancellation', () => {
  expect(1).toBe(1);
});
`;

const INTERRUPTED_DEBUG_SOURCE = `import { expect, it } from '@rstest/core';

it('fails before cancellation', () => {
  throw new Error('debug failure before cancellation');
});
it('pauses at breakpoint', () => {
  const paused = 1;
  expect(paused).toBe(1);
});
it('never runs after cancellation', () => {
  expect(1).toBe(1);
});
`;

const DEBUG_PAUSE_LINE = INTERRUPTED_DEBUG_SOURCE.split('\n').indexOf(
  '  const paused = 1;',
);
assert.ok(DEBUG_PAUSE_LINE >= 0, 'debug breakpoint line must exist');

interface RecordedRun {
  endCount: number;
  enqueuedItems: vscode.TestItem[];
  startedItems: vscode.TestItem[];
  passedItems: vscode.TestItem[];
  failedItems: vscode.TestItem[];
  failedMessages: vscode.TestMessage[];
  skippedItems: vscode.TestItem[];
  erroredItems: vscode.TestItem[];
}

const createRunRecorder = (
  createBaseRun?: (request: vscode.TestRunRequest) => vscode.TestRun,
) => {
  const runs: RecordedRun[] = [];
  const createTestRun = (request: vscode.TestRunRequest): vscode.TestRun => {
    const record: RecordedRun = {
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
    const run: vscode.TestRun = createBaseRun?.(request) ?? {
      isPersisted: true,
      name: '',
      token: new vscode.CancellationTokenSource().token,
      onDidDispose: new vscode.EventEmitter<void>().event,
      addCoverage: () => {},
      appendOutput: () => {},
      end: () => {},
      enqueued: () => {},
      errored: () => {},
      failed: () => {},
      passed: () => {},
      skipped: () => {},
      started: () => {},
    };
    const orig = {
      enqueued: run.enqueued.bind(run),
      started: run.started.bind(run),
      passed: run.passed.bind(run),
      failed: run.failed.bind(run),
      skipped: run.skipped.bind(run),
      errored: run.errored.bind(run),
      end: run.end.bind(run),
    };
    run.enqueued = (test) => {
      record.enqueuedItems.push(test);
      orig.enqueued(test);
    };
    run.started = (test) => {
      record.startedItems.push(test);
      orig.started(test);
    };
    run.passed = (test, duration) => {
      record.passedItems.push(test);
      orig.passed(test, duration);
    };
    run.failed = (test, message, duration) => {
      record.failedItems.push(test);
      record.failedMessages.push(
        ...(Array.isArray(message) ? message : [message]),
      );
      orig.failed(test, message, duration);
    };
    run.skipped = (test) => {
      record.skippedItems.push(test);
      orig.skipped(test);
    };
    run.errored = (test, message, duration) => {
      record.erroredItems.push(test);
      orig.errored(test, message, duration);
    };
    run.end = () => {
      record.endCount += 1;
      orig.end();
    };
    return run;
  };
  return { runs, createTestRun };
};

const waitForTempTestFile = (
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

const assertInterruptedPartialState = async (
  api: RstestExports,
  run: RecordedRun,
  {
    expectedError,
    inFlightCase,
  }: { expectedError: string; inFlightCase: string },
) => {
  assert.deepStrictEqual(
    run.failedItems.map((item) => item.label),
    ['fails before cancellation'],
  );
  assert.ok(
    run.failedMessages.some((message) =>
      String(message.message).includes(expectedError),
    ),
    'recorded failure message should remain visible',
  );
  assert.deepStrictEqual(run.passedItems, []);
  assert.deepStrictEqual(run.skippedItems, []);
  assert.deepStrictEqual(run.erroredItems, []);
  assert.ok(
    run.startedItems.some((item) => item.label === inFlightCase),
    'in-flight case should remain in its started (unfinished) state',
  );
  assert.ok(
    !run.startedItems.some(
      (item) => item.label === 'never runs after cancellation',
    ),
    'subsequent case in the same file should remain unfinished',
  );

  const diagnostics = vscode.languages.getDiagnostics(TEMP_TEST_URI);
  assert.ok(
    diagnostics.some(
      (diagnostic) =>
        diagnostic.source === 'rstest' &&
        diagnostic.message.includes(expectedError),
    ),
    'failure diagnostic should remain published after cancellation',
  );

  // Re-resolve the live TestItem: editing the file during watch mode rebuilds
  // the tree node, and TestErrorStore keys on the current TestItem instance.
  const currentFileItem = getTestItemByLabels(api.testController.items, [
    'test',
    'interrupted.test.ts',
  ]);
  await vscode.env.clipboard.writeText('');
  await vscode.commands.executeCommand(
    'rstack.rstest.copyTestItemErrors',
    currentFileItem,
  );
  assert.ok(
    (await vscode.env.clipboard.readText()).includes(expectedError),
    'copyTestItemErrors should preserve the recorded failure after cancellation',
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

      const { runs, createTestRun } = createRunRecorder();
      await api.startTestRun(
        new vscode.TestRunRequest([fileItem], undefined, api.runProfile, true),
        cancellation.token,
        false,
        createTestRun,
      );
      assert.equal(runs[0].endCount, 1);
      assert.equal(runs[0].failedItems.length, 0);

      // Trigger a second watch cycle that fails case 1, blocks in case 2, and
      // never reaches case 3.
      await writeFile(TEMP_TEST_FILE, INTERRUPTED_WATCH_SOURCE);

      await waitFor(
        () => {
          assert.ok(runs.length >= 2, 'watch rerun should open a new TestRun');
          assert.ok(
            runs[1].failedItems.some(
              (item) => item.label === 'fails before cancellation',
            ),
            'first case failure should be reported before cancellation',
          );
          assert.ok(
            runs[1].startedItems.some(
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

      await assertInterruptedPartialState(api, rerun, {
        expectedError: 'failure before cancellation',
        inFlightCase: 'waits until cancelled',
      });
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
      new vscode.Location(
        TEMP_TEST_URI,
        new vscode.Position(DEBUG_PAUSE_LINE, 0),
      ),
    );
    let stopped = false;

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

      // A real TestRun is required for startDebugging's testRun association.
      const { runs, createTestRun } = createRunRecorder((req) =>
        api.testController.createTestRun(req),
      );
      const running = api.startTestRun(
        new vscode.TestRunRequest(
          [fileItem, indexFileItem],
          undefined,
          api.debugProfile,
        ),
        cancellation.token,
        false,
        createTestRun,
      );

      await waitFor(
        () => {
          assert.ok(stopped, 'debugger should pause at the second case');
          assert.ok(
            runs[0]?.failedItems.some(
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
          assert.equal(
            runs[0]?.endCount,
            1,
            'TestRun must end after cancellation',
          );
          assert.equal(sessions.size, 0, 'all debug sessions must terminate');
        },
        { timeoutMs: 60_000 },
      );
      await running;

      const debugRun = runs[0];
      await assertInterruptedPartialState(api, debugRun, {
        expectedError: 'debug failure before cancellation',
        inFlightCase: 'pauses at breakpoint',
      });
      assert.ok(
        debugRun.enqueuedItems.includes(indexFileItem),
        'second file should have been enqueued',
      );
      assert.ok(
        !debugRun.startedItems.includes(indexFileItem),
        'second queued file should not start after cancellation',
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
