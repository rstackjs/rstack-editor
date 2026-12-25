import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, rs } from '@rstest/core';
import type { TestCaseInfo, TestFileResult, TestResult } from '@rstest/core';
import type vscode from 'vscode';
import type { TestResultStatus } from '../../../src/stacks/test/compat/rstestPre013';
import { RstestDiagnostics } from '../../../src/stacks/test/diagnostics';
import { TestErrorStore } from '../../../src/stacks/test/errorStore';
import type { Project } from '../../../src/stacks/test/project';
import { TestRunReporter } from '../../../src/stacks/test/testRunReporter';

const diagnosticEntries = new Map<string, vscode.Diagnostic[]>();

rs.mock('vscode', () => {
  const vscode = {
    Diagnostic: class {
      source?: string;
      constructor(
        public range: unknown,
        public message: string,
        public severity: number,
      ) {}
    },
    DiagnosticSeverity: { Error: 0 },
    languages: {
      createDiagnosticCollection: () => ({
        clear: () => diagnosticEntries.clear(),
        set: (uri: { toString(): string }, diagnostics: vscode.Diagnostic[]) =>
          diagnosticEntries.set(uri.toString(), diagnostics),
        dispose: () => diagnosticEntries.clear(),
      }),
    },
    Uri: {
      file: (fsPath: string) => ({
        fsPath,
        scheme: 'file',
        toString: () => `file://${fsPath}`,
      }),
    },
    FileCoverage: class {},
    Location: class {
      constructor(
        public uri: unknown,
        public range: unknown,
      ) {}
    },
    Position: class {
      constructor(
        public line: number,
        public character: number,
      ) {}
    },
    Range: class {},
    TestMessage: class {
      location?: unknown;
      constructor(public message: string) {}
    },
  };
  return { ...vscode, default: vscode };
});

const TEST_PATH = '/workspace/adds.test.ts';
const TEST_URI = `file://${TEST_PATH}`;

const createRun = () => ({
  addCoverage: rs.fn(),
  appendOutput: rs.fn(),
  started: rs.fn(),
  passed: rs.fn(),
  failed: rs.fn(),
  skipped: rs.fn(),
  end: rs.fn(),
});
type RunSpies = ReturnType<typeof createRun>;
type Outcome = Exclude<TestResultStatus, 'todo'>;

// Every row a reporting handler must route: the 0.13 vocabulary plus the
// pre-0.13 aliases that normalize onto it.
const STATUS_CASES = [
  ['passed', 'passed'],
  ['failed', 'failed'],
  ['skipped', 'skipped'],
  ['todo', 'skipped'],
  // COMPAT(rstest<0.13): legacy vocabulary rows, deleted with the shim.
  ['pass', 'passed'],
  ['fail', 'failed'],
  ['skip', 'skipped'],
] as const;

// COMPAT(rstest<0.13): the installed devDependency still types reporter
// statuses as pass/fail/skip, while these fixtures use the 0.13 vocabulary.
// One cast here instead of `as any` at every fixture; deleted with the shim.
const payload = <T>(value: object): T => value as T;

const fileResult = (status: string): TestFileResult =>
  payload<TestFileResult>({
    testId: `file:${TEST_PATH}`,
    testPath: TEST_PATH,
    name: 'adds.test.ts',
    project: 'default',
    status,
    duration: 5,
    results: [],
  });

const caseResult = (
  status: string,
  overrides: Partial<TestResult> = {},
): TestResult =>
  payload<TestResult>({
    testId: 'case:adds',
    testPath: TEST_PATH,
    name: 'adds',
    parentNames: [],
    project: 'default',
    status,
    duration: 2,
    ...overrides,
  });

const caseStart = (name: string, testId: string): TestCaseInfo =>
  payload<TestCaseInfo>({
    testId,
    testPath: TEST_PATH,
    name,
    parentNames: [],
    project: 'default',
  });

const setup = () => {
  const caseItem = { label: 'adds', children: new Map() };
  const fileItem = {
    label: 'adds.test.ts',
    children: new Map([['adds', caseItem]]),
  };
  const project = payload<Project>({
    testFiles: new Map([[TEST_URI, { testItem: fileItem }]]),
  });
  const run = createRun();
  const reporter = new TestRunReporter(
    payload<vscode.TestRun>(run),
    project,
    [],
  );
  return { reporter, run, fileItem, caseItem };
};

const expectOnly = (run: RunSpies, outcome: Outcome) => {
  expect(run[outcome]).toHaveBeenCalledTimes(1);
  for (const other of ['passed', 'failed', 'skipped'] as const) {
    if (other !== outcome) expect(run[other]).not.toHaveBeenCalled();
  }
};

describe('TestRunReporter file results', () => {
  it.each(STATUS_CASES)(
    'reports a %s file result as %s',
    async (status, outcome) => {
      const { reporter, run, fileItem } = setup();

      await reporter.onTestFileResult(fileResult(status));

      expectOnly(run, outcome);
      if (outcome === 'failed') {
        expect(run.failed).toHaveBeenCalledWith(fileItem, [], 5);
      } else if (outcome === 'passed') {
        expect(run.passed).toHaveBeenCalledWith(fileItem, 5);
      } else {
        expect(run.skipped).toHaveBeenCalledWith(fileItem);
      }
    },
  );
});

describe('TestRunReporter case results', () => {
  it.each(STATUS_CASES)(
    'reports a %s case result as %s',
    async (status, outcome) => {
      const { reporter, run, caseItem } = setup();

      await reporter.onTestCaseResult(caseResult(status));

      expectOnly(run, outcome);
      if (outcome === 'skipped') {
        expect(run.skipped).toHaveBeenCalledWith(caseItem);
      } else if (outcome === 'failed') {
        expect(run.failed).toHaveBeenCalledWith(caseItem, [], 2);
      } else {
        expect(run.passed).toHaveBeenCalledWith(caseItem, 2);
      }
    },
  );
});

describe('TestRunReporter unknown status', () => {
  it('does not report an outcome for a status from neither vocabulary', async () => {
    const { reporter, run } = setup();

    await reporter.onTestCaseResult(caseResult('pending'));

    expect(run.passed).not.toHaveBeenCalled();
    expect(run.failed).not.toHaveBeenCalled();
    expect(run.skipped).not.toHaveBeenCalled();
  });
});

describe('TestRunReporter interrupted runs', () => {
  const setupMultiCase = () => {
    diagnosticEntries.clear();
    const fileUri = {
      fsPath: TEST_PATH,
      scheme: 'file',
      toString: () => TEST_URI,
    };
    const makeCase = (label: string) => ({
      label,
      uri: fileUri,
      range: {},
      children: new Map(),
    });
    const failedCase = makeCase('fails before cancel');
    const runningCase = makeCase('runs until cancelled');
    const pendingCase = makeCase('never starts');
    const fileItem = {
      label: 'adds.test.ts',
      uri: fileUri,
      children: new Map([
        [failedCase.label, failedCase],
        [runningCase.label, runningCase],
        [pendingCase.label, pendingCase],
      ]),
    };
    const project = payload<Project>({
      testFiles: new Map([[TEST_URI, { testItem: fileItem }]]),
    });
    const firstRun = createRun();
    const rerun = createRun();
    const createTestRun = rs.fn(() => payload<vscode.TestRun>(rerun));
    const diagnostics = new RstestDiagnostics();
    const errorStore = new TestErrorStore();
    const reporter = new TestRunReporter(
      payload<vscode.TestRun>(firstRun),
      project,
      [],
      undefined,
      createTestRun,
      '/workspace/rstest.config.ts',
      diagnostics,
      errorStore,
    );
    return {
      reporter,
      firstRun,
      rerun,
      errorStore,
      failedCase,
      runningCase,
      pendingCase,
    };
  };

  it('does not end the caller-owned initial run when endActiveRun is called', () => {
    const { reporter, firstRun } = setupMultiCase();

    reporter.endActiveRun();

    expect(firstRun.end).not.toHaveBeenCalled();
  });

  it('ends an interrupted continuous rerun without onTestRunEnd while keeping failures and unfinished cases', async () => {
    const {
      reporter,
      firstRun,
      rerun,
      errorStore,
      failedCase,
      runningCase,
      pendingCase,
    } = setupMultiCase();

    // First cycle finishes normally; startTestRun owns firstRun.end().
    await reporter.onTestRunStart();
    reporter.onWatchCycleEnd();
    expect(firstRun.end).not.toHaveBeenCalled();

    // Second cycle creates an owned TestRun, records one failure, starts a
    // second case, then stops without onWatchCycleEnd (watcher.close() interrupt).
    await reporter.onTestRunStart();
    reporter.onTestCaseStart(caseStart(failedCase.label, 'case:1'));
    await reporter.onTestCaseResult(
      caseResult('failed', {
        testId: 'case:1',
        name: failedCase.label,
        errors: [{ message: 'failure before cancellation' }],
      }),
    );
    reporter.onTestCaseStart(caseStart(runningCase.label, 'case:2'));

    reporter.endActiveRun();
    reporter.endActiveRun();

    expect(rerun.end).toHaveBeenCalledTimes(1);
    expect(rerun.failed).toHaveBeenCalledTimes(1);
    expect(rerun.failed).toHaveBeenCalledWith(
      failedCase,
      [expect.objectContaining({ message: 'failure before cancellation' })],
      2,
    );
    expect(rerun.started).toHaveBeenCalledWith(failedCase);
    expect(rerun.started).toHaveBeenCalledWith(runningCase);
    expect(rerun.started).not.toHaveBeenCalledWith(pendingCase);
    expect(rerun.passed).not.toHaveBeenCalled();
    expect(rerun.skipped).not.toHaveBeenCalled();
    expect(errorStore.get(payload<vscode.TestItem>(failedCase))).toEqual([
      expect.objectContaining({ message: 'failure before cancellation' }),
    ]);
    expect(diagnosticEntries.get(TEST_URI)).toEqual([
      expect.objectContaining({
        source: 'rstest',
        message: `[${failedCase.label}] failure before cancellation`,
      }),
    ]);
  });

  it('closes continuous reruns on onWatchCycleEnd after coverage and output', async () => {
    const { reporter, firstRun, rerun } = setupMultiCase();

    await reporter.onTestRunStart();
    reporter.onWatchCycleEnd();
    expect(firstRun.end).not.toHaveBeenCalled();

    // In 1.0 coverage arrives before summary output; rerun must stay open until onWatchCycleEnd.
    await reporter.onTestRunStart();
    await reporter.onCoverage(TEST_PATH, { covered: 1, total: 1 });
    reporter.onOutput('Cycle 2 summary\n');
    expect(rerun.end).not.toHaveBeenCalled();
    reporter.onWatchCycleEnd();
    expect(rerun.addCoverage).toHaveBeenCalledTimes(1);
    expect(rerun.appendOutput).toHaveBeenCalledWith('Cycle 2 summary\r\n');
    expect(rerun.end).toHaveBeenCalledTimes(1);
  });
});

describe('TestRunReporter error stack locations', () => {
  const resolvedTestPath = path.resolve('/workspace/adds.test.ts');

  it.each([
    [
      'file:// URL frame',
      resolvedTestPath,
      `Error: fail\n    at __webpack_require__ (/workspace/rspack/runtime/req:1:1)\n    at test (${pathToFileURL(resolvedTestPath).href}:14:5)`,
      { line: 13, character: 4 },
    ],
    [
      'Windows backslash and drive-case frame',
      'c:/workspace/adds.test.ts',
      'Error: boom\n    at test (C:\\workspace\\adds.test.ts:12:4)',
      { line: 11, character: 3 },
    ],
    [
      'Windows forward-slash module frame',
      'd:/project/adds.test.ts',
      'Error: boom\n    at Object../adds.test.ts (D:/project/adds.test.ts:9:2)',
      { line: 8, character: 1 },
    ],
  ])(
    'matches %s against testPath',
    async (_label, testPath, stack, expected) => {
      const caseItem = { label: 'adds', children: new Map() };
      const fileItem = {
        label: 'adds.test.ts',
        children: new Map([['adds', caseItem]]),
      };
      const project = payload<Project>({
        testFiles: new Map([[`file://${testPath}`, { testItem: fileItem }]]),
      });
      const run = createRun();
      const reporter = new TestRunReporter(
        payload<vscode.TestRun>(run),
        project,
        [],
      );

      await reporter.onTestCaseResult(
        caseResult('failed', {
          testPath,
          errors: [{ message: 'fail', stack }],
        }),
      );

      expect(run.failed).toHaveBeenCalledWith(
        caseItem,
        [
          expect.objectContaining({
            location: expect.objectContaining({
              range: expect.objectContaining(expected),
            }),
          }),
        ],
        2,
      );
    },
  );
});
