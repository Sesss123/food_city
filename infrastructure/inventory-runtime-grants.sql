-- Apply AFTER identity-runtime-grants.sql and retail-runtime-grants.sql as migration owner.
-- psql "$DATABASE_URL" -v runtime_role=the_existing_nonowner_role -f infrastructure/inventory-runtime-grants.sql
-- Runtime must not own tables/functions, inherit migration-owner rights, or be superuser.
GRANT USAGE ON SCHEMA inventory TO :"runtime_role";
GRANT SELECT ON ALL TABLES IN SCHEMA inventory TO :"runtime_role";
GRANT INSERT ON inventory.movements,inventory.lots,inventory.receipts,inventory.transfer_receipts,inventory.commands TO :"runtime_role";
GRANT INSERT,UPDATE ON inventory.bins,inventory.sites,inventory.product_policies,inventory.units,inventory.grns,inventory.grn_lines,inventory.transfers,inventory.transfer_lines,inventory.transfer_allocations,inventory.counts,inventory.count_lines,inventory.adjustments,inventory.reorder_rules,inventory.replenishments TO :"runtime_role";
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON inventory.positions,retail.stock FROM :"runtime_role";
REVOKE UPDATE,DELETE,TRUNCATE ON inventory.movements,inventory.lots,inventory.receipts,inventory.transfer_receipts,inventory.commands FROM :"runtime_role";
-- Projection/validation triggers run as the separate function owner with locked search_path.
-- No application role EXECUTE grant on these internal SECURITY DEFINER functions is required.
