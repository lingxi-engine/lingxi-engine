/**
 * ESLint 9 Flat Config for LingXi Engine
 * Migrated from legacy .eslintrc for ESLint 9.x
 */
import js from '@eslint/js';
import typescriptEslint from 'typescript-eslint';
import prettierConfig from 'eslint-config-prettier';
import importPlugin from 'eslint-plugin-import';

export default [
  // Ignore patterns
  {
    ignores: [
      'node_modules/**',
      '.tmp-probe/**',
      '.e2e-dual/**',
      'tmp/**',
      'dist/**',
      'workspace/**',
      'bench/**',
      'src/core/index.ts',
      'src/router.ts',
      'src/index.ts',
      'src/tests/**',
      '_*.ts',
      '_*.js',
      'mobile-dist/**',
      'stage/**',
      'mobile-app/**',
      'app/**',
      'stages/**',
      'backup*/**',
      'backups/**',
      'rollback_*/**',
      'archive*/**',
      '_archive*/**',
      '_trash_*/**',
      '_trash_*/**',
      'archives/**',
      'backup_pre_*/**',
      'backup_sync_*/**',
      '*.bak*',
      '_tmp_*/**',
      '_data_*/**',
      'data-e2e*/**',
      '_release-*/**',
      '_recheck*/**',
      '_patch*/**',
      '_verify*/**',
      '_social*/**',
      'deploy/**',
      '_check*/**',
      '_find*/**',
      '_fix*/**',
      'check-*/**',
      'deploy-*/**',
      'diff-*/**',
      'e2e*/**',
      'extract_*/**',
      'find_*/**',
      'fix_*/**',
      'probe-*/**',
      'ERR',
      'ConnectTimeout=8',
      '*.config.js',
      '*.config.mjs',
      '*.config.cjs',
      '*.cjs',
      '*.mjs',
      '*.md',
      '*.json',
      '*.yml',
      '*.yaml',
      '*.toml',
      '*.lock',
      '*.log',
      '*.sqlite',
      '*.db',
      '*.sqlite3',
      '*.wasm',
      '*.map',
      '*.min.js',
      '*.min.css',
      'web/js/app.js',
      'web/js/relay-shim.js',
      'web/js/i18n.js',
      'scripts/**',
      'web/**/*.js',
      'web/**/*.css',
      'web/**/*.html',
      'web/**/*.svg',
      'web/**/*.png',
      'web/**/*.jpg',
      'web/**/*.jpeg',
      'web/**/*.gif',
      'web/**/*.webp',
      'web/**/*.ico',
      'web/**/*.woff',
      'web/**/*.woff2',
      'web/**/*.ttf',
      'web/**/*.eot',
      'web/**/*.map',
    ],
  },

  // Base JS/TS recommended rules
  js.configs.recommended,

  // TypeScript recommended rules
  ...typescriptEslint.configs.recommended,

  // Prettier compatibility (disable conflicting rules)
  prettierConfig,

  // Custom rules for TypeScript files
  {
    files: ['**/*.ts', '**/*.tsx'],
    plugins: { import: importPlugin },
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // TypeScript specific
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      // 放行内联 import('...').T 类型注解（6 处，散落在 5 个文件；改造收益低、风险高）
      '@typescript-eslint/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-misused-promises': 'warn',
      '@typescript-eslint/require-await': 'warn',
      // 关闭（2026-12-08）：281 处违规全是防御性兜底（`x || []`、`a?.b`、`if (manager)`），
      // 类型声明偏乐观，而运行时数据来自 DB 行 / 第三方 SDK / 动态注册，TS 无法保证非空。
      // 机械按类型移除兜底会在测试覆盖不到的分支引入崩溃，故保留代码、关闭规则。
      '@typescript-eslint/no-unnecessary-condition': 'off',

      // General
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      // 122 处 `catch {}` 全是故意的尽力而为兜底（关停清理 / 日志降级），不是漏写处理
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-debugger': 'warn',
      'no-alert': 'warn',
      'no-duplicate-imports': 'error',
      // `const self = this` 是 app-connect 路由注册的既有惯用法（registerRoutes 内大量回调）
      '@typescript-eslint/no-this-alias': ['error', { allowedNames: ['self'] }],
      'no-unreachable': 'error',
      'no-constant-condition': ['warn', { checkLoops: false }],
      'prefer-const': 'error',
      'no-var': 'error',
      'object-shorthand': 'error',
      'prefer-arrow-callback': 'error',
      'prefer-template': 'error',
      'template-curly-spacing': 'error',

      // Async/await
      // 关闭基础规则（2026-12-08）：它不理解 TS 的 Promise/thenable 返回类型，在 TS 文件里产生 120 处误报；
      // 交由 @typescript-eslint/require-await 接管（92 处真实「async 无 await」，保留 warn 待人工评估）
      'require-await': 'off',

      // Imports — 降级为 warn（2026-12-04）：现有 271 处违规。自动修复会重排导入，
      // 而副作用导入（import './x.js'）的顺序会影响模块初始化，必须人工分批清理
      'import/order': ['warn', {
        groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
        pathGroups: [
          { pattern: '@/**', group: 'internal' },
          { pattern: './**', group: 'sibling' },
        ],
        pathGroupsExcludedImportTypes: ['builtin'],
        alphabetize: { order: 'asc', caseInsensitive: true },
      }],
    },
  },

  // Config files (JS/CJS/MJS)
  {
    files: ['**/*.config.js', '**/*.config.mjs', '**/*.config.cjs', '**/*.cjs', '**/*.mjs'],
    languageOptions: {
      globals: {
        module: 'readonly',
        require: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        global: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-var-requires': 'off',
    },
  },

  // Test files
  {
    files: ['**/*.test.ts', '**/*.spec.ts', '**/__tests__/**/*.ts'],
    languageOptions: {
      globals: {
        describe: 'readonly',
        it: 'readonly',
        test: 'readonly',
        expect: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
        beforeAll: 'readonly',
        afterAll: 'readonly',
        vi: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
];
