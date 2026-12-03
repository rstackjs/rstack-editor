// This file lives under a config directory that has NO tsconfig.json.
// The nearest rslint config says `projectService: true` + no explicit
// `project`, so rslint can't resolve a tsconfig for it.
//
// The LSP runs native syntax rules and fixes here. Type-aware rules are
// skipped because the file has no TypeScript project.
export const orphan = ((command: string, args: string[], options: unknown) => {
  var output = command;
  return { stdout: output, stderr: '', exitCode: 0! };
}) as unknown;
