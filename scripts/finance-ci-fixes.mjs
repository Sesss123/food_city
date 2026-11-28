import {readFileSync as read,writeFileSync as write} from 'node:fs';
const edit=(p,f)=>write(p,f(read(p,'utf8')));
edit('apps/pos-web/src/checkout.tsx',s=>s.replace('disabled={locked||!customer}','disabled={busy||!customer}'));
edit('.github/workflows/ci.yml',s=>{s=s.replaceAll('retail_security_test_pos_test_inventory_test_procurement_test_finance_test','retail_ci');s=s.replace(/(SECURITY_TEST_DATABASE_URL:.*\/)(retail_ci)/,'$1security_test').replace(/(POS_TEST_DATABASE_URL:.*\/)(retail_ci)/,'$1pos_test').replace(/(INVENTORY_TEST_DATABASE_URL:.*\/)(retail_ci)/,'$1inventory_test').replace(/(PROCUREMENT_TEST_DATABASE_URL:.*\/)(retail_ci)/,'$1procurement_test_inventory_test').replace(/(FINANCE_TEST_DATABASE_URL:.*\/)(retail_ci)/,'$1finance_test_inventory_test');s=s.replace('      - run: pnpm db:migrate',`      - name: Create isolated disposable databases
        run: |
          for database in security_test pos_test inventory_test procurement_test_inventory_test finance_test_inventory_test; do
            psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE $database"
          done
      - run: pnpm db:migrate
      - run: DATABASE_URL="$SECURITY_TEST_DATABASE_URL" pnpm db:migrate`);return s;});
