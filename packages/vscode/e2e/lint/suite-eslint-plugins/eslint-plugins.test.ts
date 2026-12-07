// Ported verbatim from web-infra-dev/rslint
// `packages/vscode-extension/__tests__/suite-eslint-plugins/eslint-plugins.test.ts` (origin/main).
import * as assert from 'assert';
import * as vscode from 'vscode';
import fs from 'node:fs';
import path from 'node:path';
import { waitForContentChange } from '../suite/fixall-helpers';
import { saveDocumentOnce } from '../utils/codeActionRegistry';
import { withCodeActionsOnSave } from '../utils/configuration';
import {
  diagnosticRuleIdIncludes,
  waitForRslintDiagnostics,
} from '../utils/diagnostics';
import {
  closeAndDeleteTemporaryDocument,
  temporaryFilePath,
} from '../utils/documents';

// End-to-end VS Code coverage for the object-form `plugins` path: rules
// mounted through a config's `plugins` run in the extension-side worker pool
// (PluginLintPool) and their diagnostics are published alongside native rules.
//
// Fixture: rslint.config.mjs mounts ./local-plugin.mjs under object-form
// `plugins` with rules local/no-null + local/prefer-array-some, plus native
// no-console.
suite('rslint object-form plugins integration', function () {
  this.timeout(120000);

  function workspaceRoot(): string {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) throw new Error('Test workspace is unavailable');
    return workspaceFolder.uri.fsPath;
  }

  function messages(diags: vscode.Diagnostic[]): string {
    return diags.map((d) => d.message).join(' | ');
  }

  // Keep the original flaky scenario first: no preceding test may warm the
  // diagnostics or code-action-on-save path in this fresh extension host.
  test('plugin auto-fix participates in source.fixAll on save', async () => {
    const tmpFile = temporaryFilePath(
      path.join(workspaceRoot(), 'src'),
      '_fixall_plugin_',
    );
    fs.writeFileSync(tmpFile, '// placeholder\n', 'utf-8');

    let doc: vscode.TextDocument | undefined;
    let testError: unknown;
    try {
      const openedDocument = await vscode.workspace.openTextDocument(tmpFile);
      doc = openedDocument;
      const editor = await vscode.window.showTextDocument(openedDocument);
      await withCodeActionsOnSave(
        openedDocument,
        { 'source.fixAll': 'explicit' },
        async () => {
          await editor.edit((b) =>
            b.replace(
              new vscode.Range(
                openedDocument.positionAt(0),
                openedDocument.positionAt(openedDocument.getText().length),
              ),
              'const numbers = [1, 2, 3];\nconst ok = numbers.filter((n) => n > 0).length > 0;\nexport { ok };\n',
            ),
          );

          const diagnostics = await waitForRslintDiagnostics(
            openedDocument,
            (diags) =>
              diags.some((d) =>
                diagnosticRuleIdIncludes(d, 'local/prefer-array-some'),
              ),
          );
          assert.ok(
            diagnostics.some((d) =>
              diagnosticRuleIdIncludes(d, 'local/prefer-array-some'),
            ),
            `prefer-array-some did not appear; cannot exercise fixAll. Got: ${messages(diagnostics)}`,
          );

          await saveDocumentOnce(
            openedDocument,
            'Document should complete the plugin code-action-on-save pipeline',
          );
          await waitForContentChange(
            openedDocument,
            (content) => !content.includes('.filter('),
            60000,
          );

          assert.ok(
            !openedDocument.getText().includes('.filter('),
            `Plugin fix (filter -> some) should apply via source.fixAll on save.\nContent: ${openedDocument.getText()}`,
          );
          assert.ok(
            openedDocument.getText().includes('.some('),
            `Expected '.some(' after fixAll.\nContent: ${openedDocument.getText()}`,
          );
        },
      );
    } catch (error) {
      testError = error;
    }

    const errors: unknown[] = [];
    if (testError) errors.push(testError);
    try {
      await closeAndDeleteTemporaryDocument(doc, tmpFile);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        'Plugin on-save test and temporary-file cleanup failed',
      );
    }
  });

  test('mounted plugin rules report, merged with native rules', async () => {
    const filePath = path.join(workspaceRoot(), 'src', 'index.ts');
    const doc = await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(doc);

    const diagnostics = await waitForRslintDiagnostics(doc, (diags) =>
      diags.some((d) => diagnosticRuleIdIncludes(d, 'local/no-null')),
    );
    const msgs = messages(diagnostics);

    // Both plugin rules must come back from the worker...
    assert.ok(
      diagnostics.some((d) => diagnosticRuleIdIncludes(d, 'local/no-null')),
      `Expected local/no-null. Got: ${msgs}`,
    );
    assert.ok(
      diagnostics.some((d) =>
        diagnosticRuleIdIncludes(d, 'local/prefer-array-some'),
      ),
      `Expected local/prefer-array-some. Got: ${msgs}`,
    );
    // ...alongside the natively-linted rule, proving the merge.
    assert.ok(
      diagnostics.some((d) => diagnosticRuleIdIncludes(d, 'no-console')),
      `Expected native no-console merged with plugin diagnostics. Got: ${msgs}`,
    );
  });

  // Extension-local addition (#145): exercises the lint worker's
  // `rslint/typeService` transport with a cross-file type-aware plugin rule,
  // live edits, superseding cancellation, and document close/retirement.
  test('type-aware plugin rule queries Go type services across live edits', async () => {
    const filePath = path.join(workspaceRoot(), 'src', 'typed.ts');
    const doc = await vscode.workspace.openTextDocument(filePath);
    const editor = await vscode.window.showTextDocument(doc);
    const originalText = doc.getText();
    const replaceAll = async (text: string): Promise<void> => {
      const ok = await editor.edit((builder) =>
        builder.replace(
          new vscode.Range(
            doc.positionAt(0),
            doc.positionAt(doc.getText().length),
          ),
          text,
        ),
      );
      assert.strictEqual(ok, true, 'expected editor edit to succeed');
    };

    try {
      const initial = await waitForRslintDiagnostics(doc, (diags) =>
        diags.some((d) => diagnosticRuleIdIncludes(d, 'local/no-secret-token')),
      );
      assert.ok(
        initial.some(
          (d) =>
            diagnosticRuleIdIncludes(d, 'local/no-secret-token') &&
            d.message.includes('SecretToken'),
        ),
        `Expected local/no-secret-token with SecretToken. Got: ${messages(initial)}`,
      );

      // Replace the SecretToken value with a plain string and add a native
      // `no-console` marker so we confirm re-lint completion without a sleep.
      await replaceAll("export const secret = 'safe';\nconsole.log(secret);\n");
      const cleared = await waitForRslintDiagnostics(
        doc,
        (diags) =>
          diags.some((d) => diagnosticRuleIdIncludes(d, 'no-console')) &&
          !diags.some((d) =>
            diagnosticRuleIdIncludes(d, 'local/no-secret-token'),
          ),
      );
      assert.ok(
        !cleared.some((d) =>
          diagnosticRuleIdIncludes(d, 'local/no-secret-token'),
        ),
        `Expected local/no-secret-token to clear after edit. Got: ${messages(cleared)}`,
      );

      // Superseding edits exercise cancellation and session retirement before
      // restoring the SecretToken expression.
      await replaceAll(
        "import { makeSecret } from './secret-types';\nexport const intermediate = makeSecret();\n",
      );
      await replaceAll(originalText);
      const restored = await waitForRslintDiagnostics(
        doc,
        (diags) =>
          !diags.some((d) => diagnosticRuleIdIncludes(d, 'no-console')) &&
          diags.some((d) =>
            diagnosticRuleIdIncludes(d, 'local/no-secret-token'),
          ),
      );
      assert.ok(
        restored.some(
          (d) =>
            diagnosticRuleIdIncludes(d, 'local/no-secret-token') &&
            d.message.includes('SecretToken'),
        ),
        `Expected local/no-secret-token to return after edit. Got: ${messages(restored)}`,
      );
    } finally {
      await replaceAll(originalText);
      await vscode.commands.executeCommand(
        'workbench.action.revertAndCloseActiveEditor',
      );
    }
  });
});
