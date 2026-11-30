import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);

/**
 * Writes the repo's `packageManager` pin into a tmpdir sandbox parent so
 * Corepack reuses the cached pnpm instead of fetching `pnpm/latest` from npm.
 */
export function writeRepoPackageManager(
  sandboxRoot: string,
  extensionDevelopmentPath: string,
): void {
  const { packageManager } = JSON.parse(
    fs.readFileSync(
      path.resolve(extensionDevelopmentPath, '../../package.json'),
      'utf8',
    ),
  ) as { packageManager?: string };
  if (packageManager) {
    fs.writeFileSync(
      path.join(sandboxRoot, 'package.json'),
      `${JSON.stringify({ packageManager })}\n`,
    );
  }
}

/**
 * Runs `pnpm install --frozen-lockfile --ignore-scripts` in `cwd`. pnpm 11
 * prints install errors (e.g. ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION) to
 * stdout, while execFile's error message carries only stderr, so a failure
 * rethrows with both streams appended.
 */
export async function pnpmInstallFrozen(cwd: string): Promise<void> {
  try {
    await execFile(
      'pnpm',
      ['install', '--frozen-lockfile', '--ignore-scripts'],
      {
        cwd,
        timeout: 90_000,
        // Windows needs a shell for pnpm's .cmd shim; the arguments are fixed
        // safe tokens and cwd is not interpolated.
        shell: process.platform === 'win32',
      },
    );
  } catch (error) {
    const { stdout = '', stderr = '' } = error as {
      stdout?: string;
      stderr?: string;
    };
    throw new Error(`${(error as Error).message}\n${stdout}${stderr}`, {
      cause: error,
    });
  }
}
