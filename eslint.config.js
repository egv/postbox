import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    // bb-plugin-postbox is a separate package with its own build (`bb plugin
    // build`) and toolchain; the root engine gate does not lint it.
    ignores: [
      'node_modules/',
      'dist/',
      'coverage/',
      '.specify/',
      'specs/',
      'bb-plugin-postbox/',
      // ACP injects these runtime skills into the workspace.
      'skills/system/',
    ],
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
