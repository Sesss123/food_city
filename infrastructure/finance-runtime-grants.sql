-- Apply after identity/retail/inventory/procurement grants as the separate migration owner.
-- Supply -v runtime_role=the_existing_nonowner_role. Never give the API ownership or superuser rights.
GRANT USAGE ON SCHEMA finance,commerce TO :"runtime_role";
GRANT SELECT ON ALL TABLES IN SCHEMA finance,commerce TO :"runtime_role";
GRANT INSERT ON finance.accounts,finance.profiles,finance.mappings,finance.periods,finance.period_actions,finance.journals,finance.lines,finance.credit_limits TO :"runtime_role";
GRANT UPDATE ON finance.profiles,finance.mappings,finance.periods,finance.period_actions,finance.journals,finance.credit_limits TO :"runtime_role";
GRANT INSERT ON ALL TABLES IN SCHEMA commerce TO :"runtime_role";
GRANT UPDATE ON commerce.members,commerce.pricing_policies TO :"runtime_role";
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON finance.sources FROM :"runtime_role";
REVOKE UPDATE,DELETE,TRUNCATE ON finance.accounts,finance.lines,commerce.tax_rules,commerce.campaigns,commerce.loyalty_policies,commerce.points_events,commerce.point_allocations,commerce.refund_points,commerce.restored_lots FROM :"runtime_role";
REVOKE DELETE,TRUNCATE ON finance.journals,finance.periods,finance.period_actions,finance.credit_limits,finance.profiles,finance.mappings,commerce.members,commerce.pricing_policies FROM :"runtime_role";
-- Deferred source triggers execute as their locked-search-path migration owner.
-- Do not grant application EXECUTE on the internal finance capture/auto-journal functions.
