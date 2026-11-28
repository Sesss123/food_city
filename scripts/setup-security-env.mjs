import {readFileSync,appendFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
const current=readFileSync('.env','utf8');let added=0;
for(const key of ['IDENTITY_CSRF_KEY','IDENTITY_MFA_KEY','IDENTITY_AUDIT_KEY'])if(!new RegExp('^'+key+'=','m').test(current)){appendFileSync('.env','\n'+key+'='+randomBytes(32).toString('hex')+'\n');added++;}
console.log(`Added ${added} independent local security keys; no existing values changed.`);
