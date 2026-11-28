import { defineConfig } from 'vitest/config';
import ts from 'typescript';
export default defineConfig({
  plugins:[{name:'nest-legacy-decorators',enforce:'pre',transform(code,id){
    if(!id.replaceAll('\\','/').includes('/apps/api/') || !id.endsWith('.ts'))return;
    return {code:ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.ESNext,experimentalDecorators:true,emitDecoratorMetadata:true}}).outputText,map:null};
  }}],
  test:{include:['tests/unit/**/*.test.ts','apps/api/src/**/*.spec.ts'],coverage:{include:['packages/*/src/**','apps/api/src/**']}},
});
