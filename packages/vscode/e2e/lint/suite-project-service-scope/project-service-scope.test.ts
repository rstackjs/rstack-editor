// Ported from web-infra-dev/rslint
// `packages/vscode-extension/__tests__/suite-project-service-scope/project-service-scope.test.ts` (origin/main).
import * as assert from 'assert';
import * as vscode from 'vscode';
import path from 'node:path';
import { findFixAllAction, requestFixAll } from '../suite/fixall-helpers';
import {
  diagnosticRuleIdIncludes,
  waitForRslintDiagnostics as waitForDiagnostics,
} from '../utils/diagnostics';

// All three fixtures have a redundant `exitCode: 0!` assertion. Its rule
// exercises the ProjectService type-aware gate because no-unused-vars runs
// without type information in Rslint 0.11. Native rules mark lint completion
// for files outside tsconfig.include and under the config without a tsconfig.
suite('rslint projectService type-aware scope', function () {
  this.timeout(120000);
  const typeAwareRule = 'no-unnecessary-type-assertion';

  function workspaceRoot(): string {
    return vscode.workspace.workspaceFolders![0].uri.fsPath;
  }

  // Only inspect rslint-originated diagnostics — TS's own 6133 ("declared but
  // never read") is also emitted on the same lines and would otherwise confuse
  // the assertion.
  function rslintDiagnostics(diags: vscode.Diagnostic[]): vscode.Diagnostic[] {
    return diags.filter((d) => d.source === 'rslint');
  }

  test('src/covered.ts (in tsconfig include) runs type-aware rules', async () => {
    const doc = await vscode.workspace.openTextDocument(
      path.join(workspaceRoot(), 'src/covered.ts'),
    );
    await vscode.window.showTextDocument(doc);

    const diagnostics = await waitForDiagnostics(doc, (diags) =>
      rslintDiagnostics(diags).some((d) =>
        diagnosticRuleIdIncludes(d, typeAwareRule),
      ),
    );

    const rslintDiags = rslintDiagnostics(diagnostics);
    assert.ok(
      rslintDiags.some((d) => diagnosticRuleIdIncludes(d, typeAwareRule)),
      `Expected ${typeAwareRule} on src/covered.ts. Got: ${rslintDiags.map((d) => d.message).join(' | ')}`,
    );
  });

  test('test/skills.test.ts (outside tsconfig include) skips type-aware rules', async () => {
    const doc = await vscode.workspace.openTextDocument(
      path.join(workspaceRoot(), 'test/skills.test.ts'),
    );
    await vscode.window.showTextDocument(doc);

    // Wait for `no-console` (non-type-aware, must fire on the fixture's
    // console.log) — its presence proves rslint has finalized this file's
    // diagnostics, so the negative assertion below can run synchronously
    // instead of waiting on a fixed-duration sleep.
    const diagnostics = await waitForDiagnostics(doc, (diags) =>
      rslintDiagnostics(diags).some((d) =>
        diagnosticRuleIdIncludes(d, 'no-console'),
      ),
    );

    const rslintDiags = rslintDiagnostics(diagnostics);
    assert.ok(
      rslintDiags.some((d) => diagnosticRuleIdIncludes(d, 'no-console')),
      `Expected no-console marker to appear on test/skills.test.ts. Got: ${rslintDiags.map((d) => d.message).join(' | ')}`,
    );
    assert.ok(
      !rslintDiags.some((d) => diagnosticRuleIdIncludes(d, typeAwareRule)),
      `Expected ${typeAwareRule} to be skipped outside tsconfig.include. Got: ${rslintDiags.map((d) => d.message).join(' | ')}`,
    );
  });

  test('template-nested/orphan.ts (nested config without tsconfig) filters type-aware rules', async () => {
    const doc = await vscode.workspace.openTextDocument(
      path.join(workspaceRoot(), 'template-nested/orphan.ts'),
    );
    await vscode.window.showTextDocument(doc);

    const diagnostics = await waitForDiagnostics(doc, (diags) =>
      rslintDiagnostics(diags).some((d) =>
        diagnosticRuleIdIncludes(d, 'no-var'),
      ),
    );

    const rslintDiags = rslintDiagnostics(diagnostics);
    assert.ok(
      rslintDiags.some((d) => diagnosticRuleIdIncludes(d, 'no-var')),
      `Expected native no-var marker. Got: ${rslintDiags.map((d) => d.message).join(' | ')}`,
    );
    assert.ok(
      !rslintDiags.some((d) => diagnosticRuleIdIncludes(d, typeAwareRule)),
      `Expected ${typeAwareRule} to be skipped without a resolved tsconfig. Got: ${rslintDiags.map((d) => d.message).join(' | ')}`,
    );
  });

  test('native fixAll remains available without a resolved tsconfig', async () => {
    const doc = await vscode.workspace.openTextDocument(
      path.join(workspaceRoot(), 'template-nested/orphan.ts'),
    );
    await vscode.window.showTextDocument(doc);
    await waitForDiagnostics(doc, (diags) =>
      rslintDiagnostics(diags).some((d) =>
        diagnosticRuleIdIncludes(d, 'no-var'),
      ),
    );

    const fixAll = findFixAllAction(await requestFixAll(doc));
    const edits = fixAll?.edit?.get(doc.uri);
    assert.ok(edits && edits.length > 0, 'Expected a native fixAll edit');
    assert.ok(
      edits.some((edit) => edit.newText.includes('let output = command;')),
      `Expected no-var fix in fixAll edit. Got: ${edits.map((edit) => edit.newText).join(' | ')}`,
    );
  });
});
