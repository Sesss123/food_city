BEGIN;
CREATE SCHEMA retail;
CREATE TABLE retail.products (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES public."Organization"(id),
 sku varchar(64) NOT NULL, name varchar(200) NOT NULL, plu varchar(32), unit varchar(8) NOT NULL CHECK(unit IN ('each','kg')),
 active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,sku), UNIQUE(organization_id,plu), UNIQUE(id,organization_id)
);
CREATE INDEX product_search ON retail.products(organization_id,lower(name),id);
CREATE INDEX product_keyset ON retail.products(organization_id,id);
CREATE INDEX product_name_prefix ON retail.products(organization_id,lower(name) text_pattern_ops);
CREATE INDEX product_sku_prefix ON retail.products(organization_id,lower(sku) text_pattern_ops);
CREATE TABLE retail.barcodes (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, product_id uuid NOT NULL, code varchar(64) NOT NULL,
 UNIQUE(organization_id,code), FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE retail.prices (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, product_id uuid NOT NULL,
 price numeric(19,4) NOT NULL CHECK(price>=0), tax_bps integer NOT NULL DEFAULT 0 CHECK(tax_bps BETWEEN 0 AND 10000),
 tax_inclusive boolean NOT NULL DEFAULT true, updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(branch_id,product_id), FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE retail.stock (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, product_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL DEFAULT 0 CHECK(quantity>=0), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(branch_id,product_id), FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE retail.customers (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES public."Organization"(id), name varchar(200) NOT NULL,
 member_code varchar(64) NOT NULL, phone varchar(32), active boolean NOT NULL DEFAULT true,
 points bigint NOT NULL DEFAULT 0 CHECK(points>=0), UNIQUE(organization_id,member_code), UNIQUE(id,organization_id)
);
CREATE TABLE retail.promotions (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, product_id uuid,
 name varchar(100) NOT NULL, discount_bps integer NOT NULL CHECK(discount_bps BETWEEN 1 AND 10000),
 starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL, CHECK(ends_at>starts_at),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE INDEX promotion_scope ON retail.promotions(branch_id,starts_at,ends_at);
CREATE TABLE retail.coupons (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, code varchar(64) NOT NULL,
 kind varchar(8) NOT NULL CHECK(kind IN ('percent','fixed')), value numeric(19,4) NOT NULL CHECK(value>0),
 minimum numeric(19,4) NOT NULL DEFAULT 0 CHECK(minimum>=0), usage_limit integer NOT NULL CHECK(usage_limit>0),
 used integer NOT NULL DEFAULT 0 CHECK(used>=0 AND used<=usage_limit), starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
 CHECK(ends_at>starts_at), CHECK(kind<>'percent' OR value<=100), UNIQUE(branch_id,code), UNIQUE(id,organization_id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId")
);
CREATE TABLE retail.shifts (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, terminal_id uuid NOT NULL, cashier_id uuid NOT NULL,
 opening_float numeric(19,4) NOT NULL CHECK(opening_float>=0), opened_at timestamptz NOT NULL DEFAULT now(),
 closed_at timestamptz, counted_cash numeric(19,4), expected_cash numeric(19,4), variance numeric(19,4), close_reason varchar(300),
 UNIQUE(id,organization_id), FOREIGN KEY(terminal_id,organization_id,branch_id) REFERENCES public."Terminal"(id,"organizationId","branchId"),
 FOREIGN KEY(cashier_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE UNIQUE INDEX one_open_terminal_shift ON retail.shifts(terminal_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX one_open_cashier_shift ON retail.shifts(organization_id,cashier_id) WHERE closed_at IS NULL;
CREATE TABLE retail.quotes (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, terminal_id uuid NOT NULL,
 shift_id uuid NOT NULL, cashier_id uuid NOT NULL, customer_id uuid, coupon_id uuid,
 FOREIGN KEY(coupon_id,organization_id) REFERENCES retail.coupons(id,organization_id),
 input jsonb NOT NULL, snapshot jsonb NOT NULL, total numeric(19,4) NOT NULL CHECK(total>0),
 discount_amount numeric(19,4) NOT NULL CHECK(discount_amount>=0), snapshot_hash char(64) NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, consumed_at timestamptz,
 UNIQUE(id,organization_id), FOREIGN KEY(shift_id,organization_id) REFERENCES retail.shifts(id,organization_id),
 FOREIGN KEY(terminal_id,organization_id,branch_id) REFERENCES public."Terminal"(id,"organizationId","branchId"),
 FOREIGN KEY(cashier_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id)
);
CREATE TABLE retail.receipt_counters (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, branch_id uuid NOT NULL, business_date date NOT NULL,
 sequence bigint NOT NULL CHECK(sequence>0), UNIQUE(branch_id,business_date),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId")
);
CREATE TABLE retail.sales (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, terminal_id uuid NOT NULL, shift_id uuid NOT NULL,
 cashier_id uuid NOT NULL, customer_id uuid, quote_id uuid NOT NULL UNIQUE, FOREIGN KEY(quote_id,organization_id) REFERENCES retail.quotes(id,organization_id),
 receipt_number varchar(100) NOT NULL, currency char(3) NOT NULL DEFAULT 'LKR', total numeric(19,4) NOT NULL CHECK(total>0),
 tax numeric(19,4) NOT NULL CHECK(tax>=0), discount numeric(19,4) NOT NULL CHECK(discount>=0),
 cash_applied numeric(19,4) NOT NULL CHECK(cash_applied>=0), change numeric(19,4) NOT NULL CHECK(change>=0),
 snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,organization_id), UNIQUE(organization_id,receipt_number),
 FOREIGN KEY(shift_id,organization_id) REFERENCES retail.shifts(id,organization_id),
 FOREIGN KEY(terminal_id,organization_id,branch_id) REFERENCES public."Terminal"(id,"organizationId","branchId"),
 FOREIGN KEY(cashier_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id)
);
CREATE INDEX sales_branch_time ON retail.sales(organization_id,branch_id,created_at DESC);
CREATE TABLE retail.sale_lines (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, sale_id uuid NOT NULL, product_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL CHECK(quantity>0), returned_quantity numeric(19,3) NOT NULL DEFAULT 0,
 refunded_amount numeric(19,4) NOT NULL DEFAULT 0 CHECK(refunded_amount>=0), total numeric(19,4) NOT NULL CHECK(total>=0), snapshot jsonb NOT NULL,
 CHECK(returned_quantity>=0 AND returned_quantity<=quantity), CHECK(refunded_amount<=total),
 FOREIGN KEY(sale_id,organization_id) REFERENCES retail.sales(id,organization_id),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id), UNIQUE(id,organization_id)
);
CREATE TABLE retail.payment_attempts (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, quote_id uuid NOT NULL, method varchar(8) NOT NULL CHECK(method IN ('card','qr')),
 amount numeric(19,4) NOT NULL CHECK(amount>0), status varchar(16) NOT NULL CHECK(status IN ('unavailable','pending','settled','failed','timed_out')),
 provider varchar(64), provider_reference varchar(200), expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,organization_id), UNIQUE(provider,provider_reference), FOREIGN KEY(quote_id,organization_id) REFERENCES retail.quotes(id,organization_id)
);
CREATE TABLE retail.tenders (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, sale_id uuid NOT NULL, method varchar(8) NOT NULL CHECK(method IN ('cash','card','qr')),
 amount numeric(19,4) NOT NULL CHECK(amount>0), applied numeric(19,4) NOT NULL CHECK(applied>=0), attempt_id uuid UNIQUE, FOREIGN KEY(attempt_id,organization_id) REFERENCES retail.payment_attempts(id,organization_id),
 CHECK((method='cash' AND attempt_id IS NULL) OR (method<>'cash' AND attempt_id IS NOT NULL)),
 FOREIGN KEY(sale_id,organization_id) REFERENCES retail.sales(id,organization_id)
);
CREATE TABLE retail.refund_quotes (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, sale_id uuid NOT NULL, shift_id uuid NOT NULL, cashier_id uuid NOT NULL,
 items jsonb NOT NULL, amount numeric(19,4) NOT NULL CHECK(amount>0), reason varchar(300) NOT NULL,
 restock boolean NOT NULL, expires_at timestamptz NOT NULL, consumed_at timestamptz, UNIQUE(id,organization_id),
 FOREIGN KEY(sale_id,organization_id) REFERENCES retail.sales(id,organization_id),
 FOREIGN KEY(shift_id,organization_id) REFERENCES retail.shifts(id,organization_id),
 FOREIGN KEY(cashier_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE retail.refunds (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, sale_id uuid NOT NULL, shift_id uuid NOT NULL, cashier_id uuid NOT NULL,
 quote_id uuid NOT NULL UNIQUE, FOREIGN KEY(quote_id,organization_id) REFERENCES retail.refund_quotes(id,organization_id), receipt_number varchar(100) NOT NULL, amount numeric(19,4) NOT NULL CHECK(amount>0),
 snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,organization_id), UNIQUE(organization_id,receipt_number),
 FOREIGN KEY(sale_id,organization_id) REFERENCES retail.sales(id,organization_id),
 FOREIGN KEY(shift_id,organization_id) REFERENCES retail.shifts(id,organization_id),
 FOREIGN KEY(cashier_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE retail.stock_movements (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, branch_id uuid NOT NULL, product_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL CHECK(quantity<>0), kind varchar(16) NOT NULL CHECK(kind IN ('receipt','sale','refund','adjustment')),
 reference_id uuid NOT NULL, external_reference varchar(100), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(kind,reference_id,product_id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE retail.cash_movements (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, shift_id uuid NOT NULL, actor_id uuid NOT NULL,
 kind varchar(8) NOT NULL CHECK(kind IN ('in','out')), amount numeric(19,4) NOT NULL CHECK(amount>0), reason varchar(300) NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(shift_id,organization_id) REFERENCES retail.shifts(id,organization_id),
 FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE retail.held_baskets (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, shift_id uuid NOT NULL, cashier_id uuid NOT NULL,
 label varchar(100) NOT NULL, basket jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), resumed_at timestamptz,
 FOREIGN KEY(shift_id,organization_id) REFERENCES retail.shifts(id,organization_id),
 FOREIGN KEY(cashier_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE retail.idempotency (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, actor_id uuid NOT NULL, key uuid NOT NULL,
 operation varchar(64) NOT NULL, request_hash char(64) NOT NULL, response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,actor_id,key), FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE retail.loyalty_ledger (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL, customer_id uuid NOT NULL, sale_id uuid NOT NULL UNIQUE,
 points bigint NOT NULL CHECK(points>0), reversed_points bigint NOT NULL DEFAULT 0 CHECK(reversed_points>=0 AND reversed_points<=points), created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id),
 FOREIGN KEY(sale_id,organization_id) REFERENCES retail.sales(id,organization_id)
);
CREATE TABLE retail.loyalty_policy (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL UNIQUE REFERENCES public."Organization"(id),
 spend_per_point numeric(19,4) NOT NULL CHECK(spend_per_point>0)
);
CREATE FUNCTION retail.prevent_ledger_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Retail ledger records are immutable'; END $$;
CREATE TRIGGER stock_immutable BEFORE UPDATE OR DELETE ON retail.stock_movements FOR EACH ROW EXECUTE FUNCTION retail.prevent_ledger_change();
CREATE TRIGGER sale_immutable BEFORE UPDATE OR DELETE ON retail.sales FOR EACH ROW EXECUTE FUNCTION retail.prevent_ledger_change();
CREATE TRIGGER refund_immutable BEFORE UPDATE OR DELETE ON retail.refunds FOR EACH ROW EXECUTE FUNCTION retail.prevent_ledger_change();
CREATE INDEX sale_lines_receipt ON retail.sale_lines(sale_id,id);
CREATE INDEX tenders_receipt ON retail.tenders(sale_id,id);
CREATE INDEX sales_shift_totals ON retail.sales(shift_id);
CREATE INDEX refunds_shift_totals ON retail.refunds(shift_id);
CREATE INDEX refunds_original_sale ON retail.refunds(sale_id);
CREATE INDEX cash_shift_totals ON retail.cash_movements(shift_id,kind);
CREATE INDEX held_owner_active ON retail.held_baskets(organization_id,cashier_id,created_at DESC) WHERE resumed_at IS NULL;
CREATE INDEX payment_quote_state ON retail.payment_attempts(quote_id,status,expires_at);
CREATE INDEX quote_shift ON retail.quotes(shift_id);
CREATE INDEX quote_expiry ON retail.quotes(expires_at);
CREATE INDEX refund_quote_expiry ON retail.refund_quotes(expires_at);
CREATE INDEX stock_movement_history ON retail.stock_movements(organization_id,branch_id,product_id,created_at);
CREATE INDEX customer_name_prefix ON retail.customers(organization_id,lower(name) text_pattern_ops);
CREATE INDEX customer_phone ON retail.customers(organization_id,phone);
CREATE INDEX idempotency_retention ON retail.idempotency(created_at);
COMMIT;
