-- Apply as migration owner AFTER identity, retail and inventory grants with an explicit runtime_role.
-- The API must not own these tables/functions or inherit the migration owner's role.
GRANT USAGE ON SCHEMA procurement TO :"runtime_role";
GRANT SELECT ON ALL TABLES IN SCHEMA procurement TO :"runtime_role";
GRANT INSERT ON ALL TABLES IN SCHEMA procurement TO :"runtime_role";
GRANT UPDATE ON procurement.suppliers,procurement.policies,procurement.documents TO :"runtime_role";
REVOKE UPDATE,DELETE,TRUNCATE ON procurement.supplier_history,procurement.contacts,procurement.agreements,procurement.lines,procurement.decisions,procurement.deliveries,procurement.delivery_lines,procurement.events,procurement.matches,procurement.payables,procurement.ap_entries,procurement.settlements,procurement.files FROM :"runtime_role";
REVOKE DELETE,TRUNCATE ON procurement.suppliers,procurement.policies,procurement.documents FROM :"runtime_role";
