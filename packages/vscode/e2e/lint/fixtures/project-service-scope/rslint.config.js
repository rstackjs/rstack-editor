// With no explicit project, projectService discovers tsconfig.json.
// Its include covers src only.
export default [
  { ignores: ['**/dist/**'] },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    plugins: ['@typescript-eslint'],
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
    },
    rules: {
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      // Non-type-aware marker rule. The suite relies on its diagnostic as a
      // "rslint has finished linting this file" signal, so the negative
      // assertion does not need a fixed-duration sleep.
      'no-console': 'error',
    },
  },
];
