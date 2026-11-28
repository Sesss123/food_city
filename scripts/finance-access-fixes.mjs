import {readFileSync as read,writeFileSync as write} from 'node:fs';
const edit=(p,f)=>write(p,f(read(p,'utf8')));
edit('apps/api/src/procurement/accounting.ts',s=>s.replaceAll('[p.organizationId, payable.id, id, "-" + current.total]','[p.organizationId, payable.id, id, "-" + current.total,p.userId]'));
edit('apps/api/src/identity/catalog.ts',s=>s.replace(/(code: "head-office-administrator",[\s\S]*?permissions: \[)/, '$1\n      "loyalty.manage",\n      "promotions.manage",'));
edit('packages/ui/src/finance/workbench.tsx',s=>s.replace(' if(!user||!nav.length)'," useEffect(()=>{if(nav.length&&!nav.includes(tab))setTab(nav[0]!);},[nav.join(','),tab]);\n if(!user||!nav.length)"));
