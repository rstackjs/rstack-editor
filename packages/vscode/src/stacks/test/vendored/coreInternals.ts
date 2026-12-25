/**
 * Vendored from `web-infra-dev/rstest` @ v1.0.0:
 * - `packages/core/src/utils/constants.ts` (`ROOT_SUITE_NAME`)
 * - `packages/core/src/utils/error.ts` (`parseErrorStacktrace`)
 * - `packages/core/src/utils/helper.ts` (`quoteFilter`)
 *
 * Upstream's VS Code extension lives in the same monorepo and deep-imports these
 * from `../../core/src/...`. None is reachable from the published package:
 * `@rstest/core`'s exports map is `.`, `./api`, `./internal/adapter`,
 * `./internal/browser`, `./internal/browser-runtime`, `./package.json`,
 * `./globals`, `./importMeta` — so a standalone repo has to vendor them.
 *
 * TODO: ask `@rstest/core` to export these (an `./internal/host` subpath would
 * delete this file). Until then this is a trimmed copy:
 * - no `getSourcemap` branch. The only call site is
 *   `parseErrorStacktrace({ stack })` in `testRunReporter.ts`, which never
 *   passes one, so `@jridgewell/trace-mapping` is not pulled in.
 * - no `isDebug()` default for `fullStack`. That helper lives in core's logger
 *   and keys off core's own `DEBUG` handling, which does not exist in the
 *   extension host; the caller does not pass the flag either.
 * - `isCoreDistFile` is expressed as a regex (excluding `dist/.rstest-temp/`)
 *   rather than resolving `@rstest/core/package.json` from `import.meta.url`,
 *   because this extension is bundled outside `@rstest/core`.
 *
 * The stack-frame preprocessing and filtering — `getFrameLines`,
 * `splitMethodFromFile`, `normalizeFilePath`, `stackIgnores`, the
 * http-like-file rejection, and backslash normalization — stay aligned with
 * upstream, because they decide which frame becomes the failure location in
 * the editor.
 */
import { fileURLToPath } from 'node:url';
import { parse as stackTraceParse, type StackFrame } from 'stacktrace-parser';

export const ROOT_SUITE_NAME = 'Rstest:_internal_root_suite';

export const quoteFilter = (path: string): string => `"${path}"`;

const isHttpLikeFile = (file: string): boolean => /^https?:\/\//.test(file);

const stackIgnores: RegExp[] = [
  /\/@rstest\/core/,
  /rstest\/packages\/core\/dist\/(?!\.rstest-temp\/)/,
  /node_modules\/chai/,
  /node_modules\/@vitest\/expect/,
  /node_modules\/@vitest\/snapshot/,
  /(^|\/)node:/,
  /(?:webpack|rspack)[\\/]runtime/,
  /(?:^|[\\/])(?:webpack|rspack)[\\/](?:bootstrap|startup)$/,
  // Source maps list the runtime module as a URL, so a frame mapped to it
  // points at `rstest%20runtime`.
  /rstest(?: |%20)runtime/,
  /<anonymous>/,
];

const isIgnoredFile = (file: string): boolean => {
  const normalized = file.replace(/\\/g, '/');
  return stackIgnores.some((entry) => entry.test(normalized));
};

const normalizeFilePath = (file?: string | null): string | undefined => {
  if (!file) return undefined;
  if (!file.startsWith('file://')) return file;
  try {
    return fileURLToPath(file);
  } catch {
    return file;
  }
};

/**
 * A V8 stack starts with the error's name and message, and the stack parser
 * reads any line that ends like a location as a frame, such as
 * `Error: connect ECONNREFUSED 127.0.0.1:5432`. So when a stack has `at`
 * frames, only those lines are frames, plus the `file:line` that Node puts in
 * front of a CommonJS SyntaxError. Below it Node writes the source line, a `^`
 * marker and a blank line. The marker has no `^` at the end of the input, and
 * Node leaves it out when the error spans lines.
 * Firefox and WebKit stacks have no `at` lines and no message.
 */
const getFrameLines = (stack: string): string => {
  const frameLines = stack.split('\n').filter((line) => /^\s*at /.test(line));
  if (!frameLines.length) return stack;

  const [, location] =
    /^([^\n]*:\d+)\n[^\n]*\n(?:[\t ]*\^*\n)?\n/.exec(stack) || [];
  if (location) frameLines.unshift(location);
  return frameLines.join('\n');
};

/**
 * The stack parser reads a Windows drive path after a method name only with
 * backslashes, and test bundles have `pathe` paths with forward slashes. So on
 * Windows it reads a module frame such as
 * `at Object../src/a.ts (D:/project/dist/index.mjs:67:45)` as one file named
 * `Object../src/a.ts (D:/project/dist/index.mjs`, which has no source map.
 */
const splitMethodFromFile = (frame: StackFrame): StackFrame => {
  const [, methodName, file] =
    /^(.+?) \(([a-z]:\/.*)$/i.exec(frame.file ?? '') || [];
  return methodName && file ? { ...frame, methodName, file } : frame;
};

export async function parseErrorStacktrace({
  stack,
  fullStack = false,
}: {
  fullStack?: boolean;
  stack: string;
}): Promise<StackFrame[]> {
  const stackFrames = stackTraceParse(getFrameLines(stack))
    .map(splitMethodFromFile)
    .map((frame) => {
      const file = normalizeFilePath(frame.file);
      return file ? { ...frame, file } : frame;
    });

  if (fullStack) {
    return stackFrames;
  }

  return stackFrames.filter((frame) => {
    if (!frame.file || isHttpLikeFile(frame.file)) {
      return false;
    }

    return !isIgnoredFile(frame.file);
  });
}
