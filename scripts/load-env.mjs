import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
// Child process gets local .env values without printing or interpreting them as shell code.
const values=Object.fromEntries(readFileSync('.env','utf8').split(/\r?\n/).filter(line=>/^[A-Z_]+=/.test(line)).map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
const [command,...args]=process.argv.slice(2);
if(!command) throw new Error('Usage: node scripts/load-env.mjs <command> [arguments]');
const result=spawnSync(command,args,{stdio:'inherit',env:{...values,...process.env},shell:process.platform==='win32'});
process.exit(result.status ?? 1);
