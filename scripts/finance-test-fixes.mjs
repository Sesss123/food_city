import {readFileSync as read,writeFileSync as write} from 'node:fs';
const edit=(p,f)=>write(p,f(read(p,'utf8')));
edit('apps/pos-web/src/checkout.tsx',s=>s.replace('disabled={busy||!customer}','disabled={!!pending||!customer}'));
edit('apps/api/src/commerce/campaigns.spec.ts',s=>s.replaceAll("'a'","'00000000-0000-4000-8000-000000000001'").replaceAll("'b'","'00000000-0000-4000-8000-000000000002'"));
