import {existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {chromium} from '@playwright/test';
let channel=process.env.PLAYWRIGHT_CHANNEL;
if(!channel&&!existsSync(chromium.executablePath())){
 if(existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'))channel='msedge';
 else if(existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe'))channel='chrome';
}
const env={...process.env,...(channel?{PLAYWRIGHT_CHANNEL:channel}:{})};
if(channel)console.log('Using installed browser channel: '+channel);
const result=spawnSync('pnpm',['test:e2e'],{env,stdio:'inherit',shell:process.platform==='win32'});process.exit(result.status ?? 1);
