-- psql -v runtime_role=the_existing_nonowner_role -f infrastructure/retail-runtime-grants.sql
-- Run as migration owner after checkout migration. Never grant schema ownership to the API.
GRANT USAGE ON SCHEMA retail TO :"runtime_role";
GRANT SELECT ON ALL TABLES IN SCHEMA retail TO :"runtime_role";
GRANT INSERT ON retail.products,retail.barcodes,retail.promotions,retail.sales,retail.tenders,retail.refunds,retail.stock_movements,retail.cash_movements,retail.idempotency TO :"runtime_role";
GRANT INSERT,UPDATE ON retail.prices,retail.stock,retail.customers,retail.coupons,retail.shifts,retail.quotes,retail.receipt_counters,retail.sale_lines,retail.payment_attempts,retail.refund_quotes,retail.held_baskets,retail.loyalty_ledger,retail.loyalty_policy TO :"runtime_role";
GRANT INSERT ON public."OutboxEvent" TO :"runtime_role";
REVOKE UPDATE,DELETE,TRUNCATE ON retail.sales,retail.refunds,retail.stock_movements,retail.tenders,retail.cash_movements,retail.idempotency FROM :"runtime_role";
