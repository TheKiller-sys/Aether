export default [
    {
        files: ['src/**/*.js'],
        languageOptions: {
            ecmaVersion: 2023,
            sourceType: 'module',
            globals: {
                process: 'readonly', Buffer: 'readonly', console: 'readonly',
                setTimeout: 'readonly', clearTimeout: 'readonly',
                setInterval: 'readonly', clearInterval: 'readonly',
                URL: 'readonly', URLSearchParams: 'readonly', fetch: 'readonly',
                AbortController: 'readonly', setImmediate: 'readonly',
            },
        },
        rules: {
            'no-undef': 'error',
            'no-unused-vars': ['warn', { args: 'none', varsIgnorePattern: '^_' }],
        },
    },
    {
        files: ['src/coding/runtime/browser.js'],
        languageOptions: {
            globals: { document: 'readonly', window: 'readonly' },
        },
    },
];
