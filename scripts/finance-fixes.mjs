import {readFileSync as read,writeFileSync as write} from 'node:fs';
const edit=(p,f)=>write(p,f(read(p,'utf8')));
for(const p of ['tests/integration/inventory-runtime.mjs','tests/integration/pos-database.mjs'])edit(p,s=>s.replace(/for \(const folder of \[([\s\S]*?)\]\)/,(_,body)=>'for (const folder of ['+[...new Set(body.split('\n').map(l=>l.trim()).filter(Boolean))].map(l=>'\n      '+l).join('')+'\n    ])'));
edit('tests/integration/procurement-database.mjs',s=>s.replace(/if \(false\)[\s\S]*?const \{ ProcurementBase \}/,'const { ProcurementBase }'));
edit('apps/api/src/commerce/management.ts',s=>s.replace("g.permissions.includes('loyalty.manage')","g.permission==='loyalty.manage'"));
edit('apps/api/src/finance/queries.ts',s=>s.replace("${type==='balance-sheet'?'':'AND j.accounting_date>=$3::date'}","${type==='balance-sheet'?'AND $3::date IS NOT NULL':'AND j.accounting_date>=$3::date'}"));
edit('apps/api/src/pos/engine.ts',s=>s.replace('  loyaltyRedemption?:','  forceDiscountApproval?:boolean;\n  loyaltyRedemption?:'));
edit('apps/api/src/pos/checkout.service.ts',s=>s.replace('if(campaignExcess>fixed(snapshot.manualDiscount))snapshot.manualDiscount=decimal(campaignExcess);','if(campaignExcess>0n){snapshot.forceDiscountApproval=true;if(campaignExcess>fixed(snapshot.manualDiscount))snapshot.manualDiscount=decimal(campaignExcess);}').replace('            quote.discount_amount,\n          );','            quote.discount_amount,\n            quote.snapshot.forceDiscountApproval??false,\n          );'));
