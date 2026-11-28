import js from '@eslint/js';
import ts from 'typescript-eslint';
export default ts.config({ignores:['**/dist/**','**/node_modules/**','**/generated/**','scripts/*.cjs','tests/load/**','scripts/*.mjs','tests/integration/*.mjs']},js.configs.recommended,...ts.configs.recommended,{files:['**/*.ts','**/*.tsx'],rules:{'@typescript-eslint/no-explicit-any':'error'}});

