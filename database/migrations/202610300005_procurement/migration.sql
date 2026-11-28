BEGIN;
CREATE SCHEMA procurement;
ALTER TABLE inventory.movements DROP CONSTRAINT movements_kind_check;
ALTER TABLE inventory.movements ADD CONSTRAINT movements_kind_check CHECK(kind IN ('opening','grn','sale','refund','transfer_pick','transfer_dispatch','transfer_receive','adjustment','stocktake','expiry','damage','release','transfer_loss','purchase_return'));
CREATE TABLE procurement.suppliers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public."Organization"(id),code varchar(40) NOT NULL,name varchar(200) NOT NULL,
 address varchar(1000) NOT NULL DEFAULT '',tax_reference varchar(100) NOT NULL DEFAULT '',payment_days integer NOT NULL CHECK(payment_days BETWEEN 0 AND 365),active boolean NOT NULL DEFAULT true,
 version integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,organization_id),UNIQUE(organization_id,code)
);
CREATE INDEX supplier_search ON procurement.suppliers(organization_id,lower(name) text_pattern_ops,id);
CREATE TABLE procurement.supplier_history(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),supplier_id uuid NOT NULL REFERENCES procurement.suppliers(id),actor_id uuid NOT NULL REFERENCES public."User"(id),snapshot jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE procurement.contacts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,supplier_id uuid NOT NULL,name varchar(150) NOT NULL,email varchar(254),phone varchar(40),position varchar(100) NOT NULL DEFAULT '',FOREIGN KEY(supplier_id,organization_id) REFERENCES procurement.suppliers(id,organization_id));
CREATE TABLE procurement.agreements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,supplier_id uuid NOT NULL,product_id uuid NOT NULL,supplier_sku varchar(100) NOT NULL,
 unit_cost numeric(19,4) NOT NULL CHECK(unit_cost>=0),minimum_quantity numeric(19,3) NOT NULL CHECK(minimum_quantity>0),starts_on date NOT NULL,ends_on date NOT NULL,CHECK(ends_on>=starts_on),
 lead_days integer NOT NULL CHECK(lead_days BETWEEN 0 AND 365),created_by uuid NOT NULL REFERENCES public."User"(id),created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(supplier_id,organization_id) REFERENCES procurement.suppliers(id,organization_id),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id),UNIQUE(id,organization_id)
);
CREATE INDEX supplier_prices ON procurement.agreements(organization_id,supplier_id,product_id,starts_on,created_at);
CREATE TABLE procurement.policies(branch_id uuid PRIMARY KEY,organization_id uuid NOT NULL,steps jsonb NOT NULL CHECK(jsonb_typeof(steps)='array'),quantity_tolerance_bps integer NOT NULL CHECK(quantity_tolerance_bps BETWEEN 0 AND 1000),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"));
CREATE TABLE procurement.documents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,supplier_id uuid NOT NULL,
 kind varchar(12) NOT NULL CHECK(kind IN ('requisition','order','invoice','return','credit','payment')),state varchar(16) NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','pending','approved','rejected','canceled','superseded','disputed','matched','posted','settled')),
 reference varchar(120) NOT NULL,reason varchar(1000) NOT NULL,parent_id uuid,revision_of uuid,due_on date,expected_on date,created_by uuid NOT NULL,
 supplier_snapshot jsonb NOT NULL, total numeric(19,4) NOT NULL CHECK(total>=0),currency char(3) NOT NULL DEFAULT 'LKR' CHECK(currency='LKR'),terms_days integer NOT NULL CHECK(terms_days BETWEEN 0 AND 365),
 approval_steps jsonb NOT NULL DEFAULT '[]',tolerance_bps integer NOT NULL DEFAULT 0 CHECK(tolerance_bps BETWEEN 0 AND 1000),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(supplier_id,organization_id) REFERENCES procurement.suppliers(id,organization_id),
 FOREIGN KEY(parent_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(revision_of,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(created_by,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE UNIQUE INDEX supplier_external_ref ON procurement.documents(organization_id,supplier_id,kind,lower(reference)) WHERE kind IN ('invoice','credit');
CREATE UNIQUE INDEX one_document_revision ON procurement.documents(revision_of) WHERE revision_of IS NOT NULL;
CREATE UNIQUE INDEX procurement_internal_reference ON procurement.documents(organization_id,branch_id,kind,lower(reference)) WHERE kind IN ('requisition','order','return','payment');
CREATE INDEX purchasing_documents ON procurement.documents(organization_id,branch_id,kind,created_at DESC,id);
CREATE TABLE procurement.lines (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,document_id uuid NOT NULL,product_id uuid NOT NULL,
 sku varchar(64) NOT NULL,name varchar(200) NOT NULL,unit varchar(8) NOT NULL,quantity numeric(19,3) NOT NULL CHECK(quantity>0),unit_cost numeric(19,4) NOT NULL CHECK(unit_cost>=0),tax_bps integer NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),total numeric(19,4) NOT NULL CHECK(total>=0),
 order_line_id uuid,position_id uuid,agreement_id uuid,
 FOREIGN KEY(document_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id),
 FOREIGN KEY(agreement_id,organization_id) REFERENCES procurement.agreements(id,organization_id),FOREIGN KEY(position_id) REFERENCES inventory.positions(id),UNIQUE(id,organization_id),FOREIGN KEY(order_line_id,organization_id) REFERENCES procurement.lines(id,organization_id)
);
CREATE FUNCTION procurement.guard_line_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NOT EXISTS(SELECT 1 FROM procurement.documents WHERE id=NEW.document_id AND state='draft') THEN RAISE EXCEPTION 'Cannot add lines after document submission';END IF; RETURN NEW;END $$;
CREATE TRIGGER line_insert_guard BEFORE INSERT ON procurement.lines FOR EACH ROW EXECUTE FUNCTION procurement.guard_line_insert();
CREATE INDEX purchase_line_reference ON procurement.lines(order_line_id,document_id);
CREATE INDEX purchase_document_lines ON procurement.lines(document_id,id);
CREATE TABLE procurement.decisions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,document_id uuid NOT NULL,step integer NOT NULL CHECK(step>=0),actor_id uuid NOT NULL,approved boolean NOT NULL,note varchar(1000) NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(document_id,step),UNIQUE(document_id,actor_id),FOREIGN KEY(document_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId"));
CREATE TABLE procurement.deliveries(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,order_id uuid NOT NULL,grn_id uuid NOT NULL,delivery_reference varchar(120) NOT NULL,expected_on date,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(grn_id),UNIQUE(order_id,delivery_reference),FOREIGN KEY(order_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(grn_id,organization_id) REFERENCES inventory.grns(id,organization_id));
CREATE TABLE procurement.delivery_lines(organization_id uuid NOT NULL,delivery_id uuid NOT NULL REFERENCES procurement.deliveries(id),order_line_id uuid NOT NULL,grn_line_id uuid NOT NULL REFERENCES inventory.grn_lines(id),PRIMARY KEY(delivery_id,order_line_id),UNIQUE(grn_line_id),FOREIGN KEY(order_line_id,organization_id) REFERENCES procurement.lines(id,organization_id));
CREATE TABLE procurement.events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,document_id uuid NOT NULL,actor_id uuid NOT NULL REFERENCES public."User"(id),action varchar(64) NOT NULL,note varchar(1000) NOT NULL,details jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(document_id,organization_id) REFERENCES procurement.documents(id,organization_id));
CREATE TABLE procurement.matches(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,invoice_id uuid NOT NULL,evidence jsonb NOT NULL,matched boolean NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(invoice_id,organization_id) REFERENCES procurement.documents(id,organization_id));
CREATE TABLE procurement.payables(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,supplier_id uuid NOT NULL,invoice_id uuid NOT NULL UNIQUE,amount numeric(19,4) NOT NULL CHECK(amount>0),due_on date NOT NULL,authorized_by uuid NOT NULL REFERENCES public."User"(id),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,organization_id),FOREIGN KEY(invoice_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(supplier_id,organization_id) REFERENCES procurement.suppliers(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"));
CREATE TABLE procurement.ap_entries(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,payable_id uuid NOT NULL,document_id uuid NOT NULL,kind varchar(12) NOT NULL CHECK(kind IN ('invoice','credit','payment')),amount numeric(19,4) NOT NULL CHECK(amount<>0),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(document_id),FOREIGN KEY(payable_id,organization_id) REFERENCES procurement.payables(id,organization_id),FOREIGN KEY(document_id,organization_id) REFERENCES procurement.documents(id,organization_id));
CREATE TABLE procurement.settlements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,payment_id uuid NOT NULL UNIQUE,payable_id uuid NOT NULL,external_reference varchar(150) NOT NULL,evidence_document uuid NOT NULL,recorded_by uuid NOT NULL REFERENCES public."User"(id),settled_on date NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(organization_id,external_reference),FOREIGN KEY(payment_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(payable_id,organization_id) REFERENCES procurement.payables(id,organization_id));
CREATE TABLE procurement.files(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,document_id uuid NOT NULL,name varchar(150) NOT NULL,mime varchar(80) NOT NULL CHECK(mime IN ('application/pdf','text/plain')),sha256 char(64) NOT NULL,content bytea NOT NULL CHECK(octet_length(content)<=2097152),created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(document_id,organization_id) REFERENCES procurement.documents(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),UNIQUE(id,organization_id));
ALTER TABLE procurement.settlements ADD FOREIGN KEY(evidence_document,organization_id) REFERENCES procurement.files(id,organization_id);
CREATE UNIQUE INDEX settlement_reference_normalized ON procurement.settlements(organization_id,lower(external_reference));
CREATE INDEX payable_branch_due ON procurement.payables(organization_id,branch_id,due_on,id);
CREATE INDEX payable_entry_balance ON procurement.ap_entries(payable_id,created_at);
CREATE INDEX delivery_order_line ON procurement.delivery_lines(order_line_id,delivery_id);
CREATE INDEX delivery_order ON procurement.deliveries(order_id,created_at);
CREATE INDEX procurement_events_document ON procurement.events(document_id,created_at DESC);
CREATE INDEX procurement_files_document ON procurement.files(document_id,created_at);
CREATE INDEX procurement_matches_invoice ON procurement.matches(invoice_id,created_at DESC);
CREATE FUNCTION procurement.immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Procurement evidence is append only'; END $$;
DO $$ DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['supplier_history','contacts','agreements','lines','decisions','deliveries','delivery_lines','events','matches','payables','ap_entries','settlements','files'] LOOP EXECUTE format('CREATE TRIGGER immutable_row BEFORE UPDATE OR DELETE ON procurement.%I FOR EACH ROW EXECUTE FUNCTION procurement.immutable()',t);EXECUTE format('CREATE TRIGGER immutable_truncate BEFORE TRUNCATE ON procurement.%I FOR EACH STATEMENT EXECUTE FUNCTION procurement.immutable()',t);END LOOP;END $$;
CREATE FUNCTION procurement.guard_document() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF (to_jsonb(NEW)-ARRAY['state','approval_steps','tolerance_bps','updated_at'])<>(to_jsonb(OLD)-ARRAY['state','approval_steps','tolerance_bps','updated_at']) THEN RAISE EXCEPTION 'Document snapshots cannot change; create a revision';END IF;
 IF OLD.state<>'draft' AND (NEW.approval_steps<>OLD.approval_steps OR NEW.tolerance_bps<>OLD.tolerance_bps) THEN RAISE EXCEPTION 'Approval policy snapshot is frozen';END IF;
 IF NEW.state<>OLD.state AND NOT ((OLD.state='draft' AND NEW.state IN ('pending','canceled')) OR (OLD.state='pending' AND NEW.state IN ('approved','rejected','canceled')) OR (OLD.state='approved' AND NEW.state IN ('canceled','superseded','posted','settled')) OR (OLD.state IN ('draft','disputed') AND NEW.kind='invoice' AND NEW.state IN ('matched','disputed','canceled')) OR (OLD.state='matched' AND NEW.state IN ('posted','disputed'))) THEN RAISE EXCEPTION 'Invalid procurement state transition';END IF;
 RETURN NEW;END $$;
CREATE TRIGGER document_guard BEFORE UPDATE ON procurement.documents FOR EACH ROW EXECUTE FUNCTION procurement.guard_document();
CREATE TRIGGER document_no_delete BEFORE DELETE ON procurement.documents FOR EACH ROW EXECUTE FUNCTION procurement.immutable();
CREATE TRIGGER document_no_truncate BEFORE TRUNCATE ON procurement.documents FOR EACH STATEMENT EXECUTE FUNCTION procurement.immutable();
INSERT INTO public."Permission"(id,code) VALUES(gen_random_uuid(),'purchases.approve.high'),(gen_random_uuid(),'finance.payments.authorize'),(gen_random_uuid(),'finance.payments.record') ON CONFLICT(code) DO NOTHING;
INSERT INTO public."RolePermission"("roleId","permissionId") SELECT r.id,p.id FROM public."Role" r CROSS JOIN public."Permission" p WHERE (r.code='system-owner' AND p.code IN ('purchases.approve.high','finance.payments.authorize','finance.payments.record')) OR (r.code='finance-manager' AND p.code IN ('purchases.approve.high','finance.payments.authorize','finance.payments.record')) OR (r.code='accountant' AND p.code='finance.payments.record') ON CONFLICT DO NOTHING;
COMMIT;
