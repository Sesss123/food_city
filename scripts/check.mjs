import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const local=Object.fromEntries(readFileSync('.env','utf8').split(/\r?\n/).filter(l=>/^[A-Z_]+=/.test(l)).map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1)];}));
const commands={
  peers:['pnpm',['peers','check']],generate:['pnpm',['db:generate']],validate:['pnpm',['db:validate']],
  build:['pnpm',['build']],lint:['pnpm',['lint']],typecheck:['pnpm',['typecheck']],unit:['pnpm',['test']],
  openapi:['pnpm',['openapi']],browser:['pnpm',['test:e2e']],migrate:['pnpm',['db:migrate']],
  http:['node',['tests/integration/acceptance.mjs']],database:['node',['tests/integration/database.mjs']],
};
const key=process.argv[2];if(!Object.hasOwn(commands,key))throw new Error('Choose a named check: '+Object.keys(commands).join(', '));
const [command,args]=commands[key];const started=new Date().toISOString();
const result=spawnSync(command,args,{encoding:'utf8',shell:process.platform==='win32',env:{...local,...process.env},timeout:180000,maxBuffer:4*1024*1024});
let output=(result.stdout ?? '')+(result.stderr ?? '');
for(const [name,value] of Object.entries(local))if(value&&/PASSWORD|DATABASE_URL|REDIS_URL/.test(name))output=output.replaceAll(value,'[REDACTED]');
mkdirSync('docs/checks',{recursive:true});
writeFileSync('docs/checks/'+key+'.log',`Started: ${started}\nCommand: ${command} ${args.join(' ')}\nExit: ${result.status ?? 'timeout/error'}\n${result.error ? result.error.message+'\n' : ''}${output}`);
console.log(output);console.log(`CHECK ${key}: exit ${result.status ?? 'timeout/error'}`);
process.exit(result.status ?? 1);
