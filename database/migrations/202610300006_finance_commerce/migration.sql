BEGIN;
CREATE SCHEMA finance;
CREATE SCHEMA commerce;
ALTER TABLE procurement.ap_entries ADD COLUMN actor_id uuid REFERENCES public."User"(id);
CREATE TABLE finance.accounts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public."Organization"(id),code varchar(32) NOT NULL,name varchar(150) NOT NULL,category varchar(12) NOT NULL CHECK(category IN ('asset','liability','equity','revenue','expense')),control varchar(16) NOT NULL CHECK(control IN ('none','cash','receivable','payable','inventory','tax')),active boolean NOT NULL DEFAULT true,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,organization_id),UNIQUE(organization_id,code));
CREATE TABLE finance.profiles(branch_id uuid PRIMARY KEY,organization_id uuid NOT NULL,enabled boolean NOT NULL,starts_at timestamptz NOT NULL,FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"));
CREATE TABLE finance.mappings(organization_id uuid NOT NULL,branch_id uuid NOT NULL,role varchar(32) NOT NULL CHECK(role IN ('cash','cash_clearing','card','qr','revenue','output_tax','input_tax','inventory','cogs','grni','payable','supplier_settlement','variance','transfer_clearing')),account_id uuid NOT NULL,PRIMARY KEY(branch_id,role),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(account_id,organization_id) REFERENCES finance.accounts(id,organization_id));
CREATE TABLE finance.periods(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,name varchar(80) NOT NULL,starts_on date NOT NULL,ends_on date NOT NULL CHECK(ends_on>=starts_on),state varchar(8) NOT NULL DEFAULT 'open' CHECK(state IN ('open','closed')),UNIQUE(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"));
CREATE INDEX finance_period_date ON finance.periods(branch_id,starts_on,ends_on);
CREATE TABLE finance.period_actions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,period_id uuid NOT NULL,kind varchar(12) NOT NULL CHECK(kind IN ('close','reopen')),requester_id uuid NOT NULL,approver_id uuid,reason varchar(1000) NOT NULL,state varchar(12) NOT NULL CHECK(state IN ('pending','approved','rejected')),created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(period_id,organization_id) REFERENCES finance.periods(id,organization_id),FOREIGN KEY(requester_id,organization_id) REFERENCES public."User"(id,"organizationId"),FOREIGN KEY(approver_id,organization_id) REFERENCES public."User"(id,"organizationId"),CHECK(approver_id IS NULL OR approver_id<>requester_id));
CREATE UNIQUE INDEX one_pending_reopen ON finance.period_actions(period_id) WHERE state='pending';
CREATE TABLE finance.journals(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,period_id uuid NOT NULL,accounting_date date NOT NULL,source_kind varchar(40) NOT NULL,source_id uuid NOT NULL,source_ref varchar(200) NOT NULL,source_hash text NOT NULL,description varchar(1000) NOT NULL,state varchar(8) NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','posted','canceled')),created_by uuid,posted_by uuid,posted_at timestamptz,reversal_of uuid UNIQUE,flow varchar(12) NOT NULL CHECK(flow IN ('operating','investing','financing','noncash')),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,organization_id),UNIQUE(organization_id,source_kind,source_id),FOREIGN KEY(period_id,organization_id) REFERENCES finance.periods(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(reversal_of,organization_id) REFERENCES finance.journals(id,organization_id),FOREIGN KEY(created_by,organization_id) REFERENCES public."User"(id,"organizationId"),FOREIGN KEY(posted_by,organization_id) REFERENCES public."User"(id,"organizationId"));
CREATE TABLE finance.lines(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,journal_id uuid NOT NULL,account_id uuid NOT NULL,customer_id uuid,supplier_id uuid,debit numeric(19,4) NOT NULL DEFAULT 0,credit numeric(19,4) NOT NULL DEFAULT 0,CHECK((debit>0 AND credit=0) OR (credit>0 AND debit=0)),FOREIGN KEY(journal_id,organization_id) REFERENCES finance.journals(id,organization_id),FOREIGN KEY(account_id,organization_id) REFERENCES finance.accounts(id,organization_id),FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id),FOREIGN KEY(supplier_id,organization_id) REFERENCES procurement.suppliers(id,organization_id));
CREATE INDEX finance_lines_journal ON finance.lines(journal_id);
CREATE INDEX finance_lines_account ON finance.lines(organization_id,account_id,journal_id);
CREATE INDEX finance_customer_balance ON finance.lines(customer_id,journal_id) WHERE customer_id IS NOT NULL;
CREATE INDEX finance_supplier_balance ON finance.lines(supplier_id,journal_id) WHERE supplier_id IS NOT NULL;
CREATE INDEX finance_journal_date ON finance.journals(organization_id,branch_id,accounting_date,id) WHERE state='posted';
CREATE TABLE finance.sources(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,kind varchar(40) NOT NULL,source_id uuid NOT NULL,journal_id uuid,details jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(organization_id,kind,source_id),FOREIGN KEY(journal_id,organization_id) REFERENCES finance.journals(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"));
CREATE TABLE finance.credit_limits(organization_id uuid NOT NULL,branch_id uuid NOT NULL,customer_id uuid NOT NULL,credit_limit numeric(19,4) NOT NULL CHECK(credit_limit>=0),active boolean NOT NULL,PRIMARY KEY(branch_id,customer_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id));
CREATE FUNCTION finance.immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Posted financial evidence is immutable';END $$;
CREATE FUNCTION finance.guard_line() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Financial lines cannot be edited; reverse and replace';END IF;
 IF NOT EXISTS(SELECT 1 FROM finance.journals WHERE id=NEW.journal_id AND organization_id=NEW.organization_id AND state='draft') THEN RAISE EXCEPTION 'Cannot add to a posted journal';END IF;
 IF NOT EXISTS(SELECT 1 FROM finance.accounts WHERE id=NEW.account_id AND organization_id=NEW.organization_id AND active) THEN RAISE EXCEPTION 'Active account required';END IF;RETURN NEW;END $$;
CREATE TRIGGER finance_line_guard BEFORE INSERT OR UPDATE OR DELETE ON finance.lines FOR EACH ROW EXECUTE FUNCTION finance.guard_line();
CREATE FUNCTION finance.guard_journal() RETURNS trigger LANGUAGE plpgsql AS $$ DECLARE d numeric;c numeric;p finance.periods;BEGIN
 IF TG_OP='INSERT' THEN IF NEW.state<>'draft' THEN RAISE EXCEPTION 'Insert draft, then balance and post';END IF;RETURN NEW;END IF;
 IF OLD.state='posted' THEN RAISE EXCEPTION 'Posted journal cannot change';END IF;
 IF (to_jsonb(NEW)-ARRAY['state','posted_at','posted_by'])<>(to_jsonb(OLD)-ARRAY['state','posted_at','posted_by']) THEN RAISE EXCEPTION 'Draft snapshot is immutable';END IF;
 IF NEW.state='canceled' THEN RETURN NEW;END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('finance:'||NEW.organization_id::text||':'||NEW.branch_id::text,0));
 SELECT * INTO p FROM finance.periods WHERE id=NEW.period_id AND branch_id=NEW.branch_id AND organization_id=NEW.organization_id FOR SHARE;
 IF p.id IS NULL OR p.state<>'open' OR NEW.accounting_date<p.starts_on OR NEW.accounting_date>p.ends_on THEN RAISE EXCEPTION 'Accounting period is not open';END IF;
 SELECT COALESCE(sum(debit),0),COALESCE(sum(credit),0) INTO d,c FROM finance.lines WHERE journal_id=NEW.id;
 IF NEW.state<>'posted' OR d<>c OR d<=0 OR NEW.posted_at IS NULL THEN RAISE EXCEPTION 'Every posted journal must balance';END IF;RETURN NEW;END $$;
CREATE TRIGGER finance_journal_guard BEFORE INSERT OR UPDATE ON finance.journals FOR EACH ROW EXECUTE FUNCTION finance.guard_journal();
CREATE TRIGGER finance_journal_no_delete BEFORE DELETE ON finance.journals FOR EACH ROW EXECUTE FUNCTION finance.immutable();
CREATE TRIGGER finance_sources_immutable BEFORE UPDATE OR DELETE ON finance.sources FOR EACH ROW EXECUTE FUNCTION finance.immutable();
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['journals','lines','sources','period_actions'] LOOP EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON finance.%I FOR EACH STATEMENT EXECUTE FUNCTION finance.immutable()',t);END LOOP;END $$;
CREATE FUNCTION finance.map_account(o uuid,b uuid,r text) RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,finance AS $$DECLARE a uuid;BEGIN SELECT m.account_id INTO a FROM finance.mappings m JOIN finance.accounts x ON x.id=m.account_id AND x.active WHERE m.organization_id=o AND m.branch_id=b AND m.role=r;IF a IS NULL THEN RAISE EXCEPTION 'Required financial account mapping is missing: %',r;END IF;RETURN a;END $$;
CREATE FUNCTION finance.auto_journal(o uuid,b uuid,k text,s uuid,occurred timestamptz,ref text,actor uuid,items jsonb) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance AS $$DECLARE j uuid;period uuid;dt date;l jsonb;payload text;BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('finance:'||o::text||':'||b::text,0));
 IF EXISTS(SELECT 1 FROM finance.sources WHERE organization_id=o AND kind=k AND source_id=s) THEN SELECT journal_id INTO j FROM finance.sources WHERE organization_id=o AND kind=k AND source_id=s;RETURN j;END IF;
 IF jsonb_array_length(items)=0 THEN INSERT INTO finance.sources(organization_id,branch_id,kind,source_id,details) VALUES(o,b,k,s,jsonb_build_object('reason','No asset-value change','reference',ref));RETURN NULL;END IF;
 SELECT (occurred AT TIME ZONE timezone)::date INTO dt FROM public."Branch" WHERE id=b;
 SELECT id INTO period FROM finance.periods WHERE organization_id=o AND branch_id=b AND dt BETWEEN starts_on AND ends_on AND state='open';IF period IS NULL THEN RAISE EXCEPTION 'Open accounting period required for source';END IF;
 j=gen_random_uuid();payload=md5(items::text);
 INSERT INTO finance.journals(id,organization_id,branch_id,period_id,accounting_date,source_kind,source_id,source_ref,source_hash,description,created_by,flow) VALUES(j,o,b,period,dt,k,s,ref,payload,'Automatic source posting: '||k,actor,'operating');
 FOR l IN SELECT value FROM jsonb_array_elements(items) LOOP
 IF COALESCE((l->>'debit')::numeric,0)+COALESCE((l->>'credit')::numeric,0)>0 THEN INSERT INTO finance.lines(organization_id,journal_id,account_id,debit,credit,supplier_id,customer_id) VALUES(o,j,finance.map_account(o,b,l->>'role'),COALESCE((l->>'debit')::numeric,0),COALESCE((l->>'credit')::numeric,0),(l->>'supplier')::uuid,(l->>'customer')::uuid);END IF;
 END LOOP;
 UPDATE finance.journals SET state='posted',posted_at=now(),posted_by=actor WHERE id=j;
 INSERT INTO finance.sources(organization_id,branch_id,kind,source_id,journal_id,details) VALUES(o,b,k,s,j,jsonb_build_object('reference',ref,'postingFingerprint',payload));RETURN j;
END $$;
CREATE FUNCTION finance.capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance AS $$
DECLARE o uuid;b uuid;s uuid;k text;ts timestamptz;actor uuid;items jsonb='[]';amount numeric;tax numeric;cost numeric;t record;doc record;supplier uuid;ref text;contra_role text;BEGIN
 o=NEW.organization_id;s=NEW.id;k=TG_TABLE_SCHEMA||'.'||TG_TABLE_NAME;ref=s::text;
 IF TG_TABLE_NAME='sales' THEN b=NEW.branch_id;ts=NEW.created_at;actor=NEW.cashier_id;ref=NEW.receipt_number;
 ELSIF TG_TABLE_NAME='refunds' THEN SELECT branch_id INTO b FROM retail.sales WHERE id=NEW.sale_id;ts=NEW.created_at;actor=NEW.cashier_id;ref=NEW.receipt_number;
 ELSIF TG_TABLE_NAME='movements' THEN b=NEW.branch_id;ts=NEW.occurred_at;actor=NEW.actor_id;ref=NEW.reference_id::text;
 ELSE SELECT d.branch_id,COALESCE(NEW.actor_id,d.created_by) INTO b,actor FROM procurement.documents d WHERE d.id=NEW.document_id;ts=NEW.created_at;ref=NEW.document_id::text;END IF;
 IF NOT EXISTS(SELECT 1 FROM finance.profiles WHERE branch_id=b AND organization_id=o AND enabled AND starts_at<=ts) THEN RETURN NEW;END IF;
 IF TG_TABLE_NAME='sales' THEN
 FOR t IN SELECT method,sum(applied) AS amount FROM retail.tenders WHERE sale_id=s GROUP BY method LOOP items=items||jsonb_build_array(jsonb_build_object('role',t.method,'debit',t.amount));END LOOP;
 items=items||jsonb_build_array(jsonb_build_object('role','revenue','credit',NEW.total-NEW.tax),jsonb_build_object('role','output_tax','credit',NEW.tax));
 IF EXISTS(SELECT 1 FROM inventory.movements WHERE reference_id=s AND kind='sale' AND unit_cost IS NULL) THEN RAISE EXCEPTION 'Cannot post COGS with unvalued stock';END IF;
 SELECT COALESCE(sum(round(-quantity*unit_cost,4)),0) INTO cost FROM inventory.movements WHERE reference_id=s AND kind='sale';
 IF cost>0 THEN items=items||jsonb_build_array(jsonb_build_object('role','cogs','debit',cost),jsonb_build_object('role','inventory','credit',cost));END IF;
 ELSIF TG_TABLE_NAME='refunds' THEN
 SELECT COALESCE(sum(CASE WHEN l.total=0 THEN 0 ELSE round((l.snapshot->>'tax')::numeric*((x->>'previousAmount')::numeric+(x->>'amount')::numeric)/l.total,2)-round((l.snapshot->>'tax')::numeric*(x->>'previousAmount')::numeric/l.total,2) END),0) INTO tax FROM jsonb_array_elements(NEW.snapshot->'items') x JOIN retail.sale_lines l ON l.id=(x->>'lineId')::uuid;
 items=jsonb_build_array(jsonb_build_object('role','revenue','debit',NEW.amount-tax),jsonb_build_object('role','output_tax','debit',tax),jsonb_build_object('role','cash','credit',NEW.amount));
 IF EXISTS(SELECT 1 FROM inventory.movements WHERE reference_id=s AND kind='refund' AND unit_cost IS NULL) THEN RAISE EXCEPTION 'Cannot value refund without original cost';END IF;
 SELECT COALESCE(sum(CASE WHEN original.id IS NULL THEN round(m.quantity*m.unit_cost,4) ELSE round(round(-original.quantity*original.unit_cost,4)*r.total/(-original.quantity),4)-round(round(-original.quantity*original.unit_cost,4)*(r.total-m.quantity)/(-original.quantity),4) END),0) INTO cost FROM inventory.movements m LEFT JOIN inventory.movements original ON original.id=m.origin_id LEFT JOIN LATERAL(SELECT sum(x.quantity) AS total FROM inventory.movements x WHERE x.origin_id=original.id AND x.kind='refund') r ON true WHERE m.reference_id=s AND m.kind='refund';IF cost>0 THEN items=items||jsonb_build_array(jsonb_build_object('role','inventory','debit',cost),jsonb_build_object('role','cogs','credit',cost));END IF;
 ELSIF TG_TABLE_NAME='movements' THEN
 IF NEW.kind IN ('sale','refund','transfer_pick','transfer_dispatch','damage','expiry','release') THEN RETURN NEW;END IF;
 IF NEW.unit_cost IS NULL THEN RAISE EXCEPTION 'Enabled accounting requires known movement cost';END IF;amount=abs(round(NEW.quantity*NEW.unit_cost,4));
 contra_role=CASE WHEN NEW.kind IN ('grn','purchase_return') THEN 'grni' WHEN NEW.kind='transfer_receive' THEN 'transfer_clearing' ELSE 'variance' END;
 IF amount>0 THEN IF NEW.quantity>0 THEN items=jsonb_build_array(jsonb_build_object('role','inventory','debit',amount),jsonb_build_object('role',contra_role,'credit',amount));ELSE items=jsonb_build_array(jsonb_build_object('role',contra_role,'debit',amount),jsonb_build_object('role','inventory','credit',amount));END IF;END IF;
 ELSE
 SELECT * INTO doc FROM procurement.documents WHERE id=NEW.document_id;supplier=doc.supplier_id;amount=abs(NEW.amount);
 IF NEW.kind='payment' THEN items=jsonb_build_array(jsonb_build_object('role','payable','debit',amount,'supplier',supplier),jsonb_build_object('role','supplier_settlement','credit',amount));
 ELSE SELECT COALESCE(sum(round(quantity*unit_cost,4)),0) INTO cost FROM procurement.lines WHERE document_id=doc.id;tax=doc.total-cost;
 IF NEW.kind='invoice' THEN items=jsonb_build_array(jsonb_build_object('role','grni','debit',cost),jsonb_build_object('role','input_tax','debit',tax),jsonb_build_object('role','payable','credit',amount,'supplier',supplier));
 ELSE items=jsonb_build_array(jsonb_build_object('role','payable','debit',amount,'supplier',supplier),jsonb_build_object('role','grni','credit',cost),jsonb_build_object('role','input_tax','credit',tax));END IF;END IF;END IF;
 PERFORM finance.auto_journal(o,b,k,s,ts,ref,actor,items);RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER sale_finance AFTER INSERT ON retail.sales DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.capture();
CREATE FUNCTION finance.lock_source() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance AS $$
DECLARE payload jsonb;o uuid;b uuid;t record;BEGIN payload=to_jsonb(NEW);o=(payload->>'organization_id')::uuid;b=(payload->>'branch_id')::uuid;
 IF TG_TABLE_NAME='movements' THEN IF NEW.kind='transfer_receive' THEN
 FOR t IN SELECT id FROM public."Branch" WHERE id IN (SELECT source_branch FROM inventory.transfers WHERE id=NEW.reference_id UNION SELECT destination_branch FROM inventory.transfers WHERE id=NEW.reference_id) ORDER BY id LOOP PERFORM pg_advisory_xact_lock(hashtextextended('finance:'||o::text||':'||t.id::text,0));END LOOP;RETURN NEW;END IF;END IF;
 IF b IS NULL THEN IF TG_TABLE_NAME='refunds' THEN SELECT branch_id INTO b FROM retail.sales WHERE id=NEW.sale_id;ELSIF TG_TABLE_NAME='ap_entries' THEN SELECT branch_id INTO b FROM procurement.documents WHERE id=NEW.document_id;ELSE SELECT branch_id INTO b FROM retail.shifts WHERE id=NEW.shift_id;END IF;END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('finance:'||o::text||':'||b::text,0));RETURN NEW;END $$;
CREATE TRIGGER source_finance_lock BEFORE INSERT ON retail.sales FOR EACH ROW EXECUTE FUNCTION finance.lock_source();
CREATE TRIGGER source_finance_lock BEFORE INSERT ON retail.refunds FOR EACH ROW EXECUTE FUNCTION finance.lock_source();
CREATE TRIGGER source_finance_lock BEFORE INSERT ON inventory.movements FOR EACH ROW EXECUTE FUNCTION finance.lock_source();
CREATE TRIGGER source_finance_lock BEFORE INSERT ON procurement.ap_entries FOR EACH ROW EXECUTE FUNCTION finance.lock_source();
CREATE TRIGGER source_finance_lock BEFORE INSERT ON retail.shifts FOR EACH ROW EXECUTE FUNCTION finance.lock_source();
CREATE TRIGGER close_finance_lock BEFORE UPDATE ON retail.shifts FOR EACH ROW WHEN(OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL) EXECUTE FUNCTION finance.lock_source();
CREATE TRIGGER source_finance_lock BEFORE INSERT ON retail.cash_movements FOR EACH ROW EXECUTE FUNCTION finance.lock_source();
REVOKE ALL ON FUNCTION finance.lock_source() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER refund_finance AFTER INSERT ON retail.refunds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.capture();
CREATE CONSTRAINT TRIGGER stock_finance AFTER INSERT ON inventory.movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.capture();
CREATE CONSTRAINT TRIGGER payable_finance AFTER INSERT ON procurement.ap_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.capture();
CREATE FUNCTION finance.cash_capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,finance AS $$
DECLARE o uuid;b uuid;actor uuid;occurred timestamptz;k text;items jsonb='[]';amount numeric;difference numeric;BEGIN
 o=NEW.organization_id;
 IF TG_TABLE_NAME='shifts' THEN b=NEW.branch_id;actor=NEW.cashier_id;
 IF TG_OP='INSERT' THEN occurred=NEW.opened_at;k='retail.shift_open';amount=NEW.opening_float;
 IF amount>0 THEN items=jsonb_build_array(jsonb_build_object('role','cash','debit',amount),jsonb_build_object('role','cash_clearing','credit',amount));END IF;
 ELSE occurred=NEW.closed_at;k='retail.shift_close';amount=NEW.counted_cash;difference=NEW.counted_cash-NEW.expected_cash;
 IF amount>0 THEN items=jsonb_build_array(jsonb_build_object('role','cash_clearing','debit',amount),jsonb_build_object('role','cash','credit',amount));END IF;
 IF difference<0 THEN items=items||jsonb_build_array(jsonb_build_object('role','variance','debit',-difference),jsonb_build_object('role','cash','credit',-difference));ELSIF difference>0 THEN items=items||jsonb_build_array(jsonb_build_object('role','cash','debit',difference),jsonb_build_object('role','variance','credit',difference));END IF;END IF;
 ELSE SELECT branch_id INTO b FROM retail.shifts WHERE id=NEW.shift_id;actor=NEW.actor_id;occurred=NEW.created_at;k='retail.cash_movements';amount=NEW.amount;
 IF NEW.kind='in' THEN items=jsonb_build_array(jsonb_build_object('role','cash','debit',amount),jsonb_build_object('role','cash_clearing','credit',amount));ELSE items=jsonb_build_array(jsonb_build_object('role','cash_clearing','debit',amount),jsonb_build_object('role','cash','credit',amount));END IF;END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('finance:'||o::text||':'||b::text,0));
 IF NOT EXISTS(SELECT 1 FROM finance.profiles WHERE organization_id=o AND branch_id=b AND enabled AND starts_at<=occurred) THEN RETURN NEW;END IF;
 PERFORM finance.auto_journal(o,b,k,NEW.id,occurred,NEW.id::text,actor,items);RETURN NEW;END $$;
CREATE CONSTRAINT TRIGGER float_finance AFTER INSERT ON retail.shifts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.cash_capture();
CREATE CONSTRAINT TRIGGER drawer_close_finance AFTER UPDATE ON retail.shifts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN(OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL) EXECUTE FUNCTION finance.cash_capture();
CREATE CONSTRAINT TRIGGER drawer_move_finance AFTER INSERT ON retail.cash_movements DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION finance.cash_capture();
REVOKE ALL ON FUNCTION finance.cash_capture() FROM PUBLIC;
CREATE VIEW finance.expected_sources AS
 SELECT id,organization_id,branch_id,'retail.sales'::text AS kind,created_at AS occurred_at FROM retail.sales
 UNION ALL SELECT r.id,r.organization_id,s.branch_id,'retail.refunds',r.created_at FROM retail.refunds r JOIN retail.sales s ON s.id=r.sale_id
 UNION ALL SELECT id,organization_id,branch_id,'inventory.movements',occurred_at FROM inventory.movements WHERE kind NOT IN ('sale','refund','transfer_pick','transfer_dispatch','damage','expiry','release')
 UNION ALL SELECT e.id,e.organization_id,d.branch_id,'procurement.ap_entries',e.created_at FROM procurement.ap_entries e JOIN procurement.documents d ON d.id=e.document_id
 UNION ALL SELECT id,organization_id,branch_id,'retail.shift_open',opened_at FROM retail.shifts
 UNION ALL SELECT id,organization_id,branch_id,'retail.shift_close',closed_at FROM retail.shifts WHERE closed_at IS NOT NULL
 UNION ALL SELECT m.id,m.organization_id,s.branch_id,'retail.cash_movements',m.created_at FROM retail.cash_movements m JOIN retail.shifts s ON s.id=m.shift_id;
REVOKE ALL ON FUNCTION finance.map_account(uuid,uuid,text),finance.auto_journal(uuid,uuid,text,uuid,timestamptz,text,uuid,jsonb),finance.capture() FROM PUBLIC;
CREATE TABLE commerce.tax_rules(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,product_id uuid,code varchar(40) NOT NULL,version integer NOT NULL CHECK(version>0),rate_bps integer NOT NULL CHECK(rate_bps BETWEEN 0 AND 10000),inclusive boolean NOT NULL,starts_at timestamptz NOT NULL,legal_reference varchar(500) NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(branch_id,code,version),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id));
CREATE UNIQUE INDEX tax_schedule_unique ON commerce.tax_rules(branch_id,COALESCE(product_id,'00000000-0000-0000-0000-000000000000'::uuid),starts_at);
CREATE TABLE commerce.campaigns(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,name varchar(120) NOT NULL,version integer NOT NULL CHECK(version>0),priority integer NOT NULL,stack_group varchar(40) NOT NULL,stackable boolean NOT NULL,starts_at timestamptz NOT NULL,ends_at timestamptz NOT NULL CHECK(ends_at>starts_at),definition jsonb NOT NULL,supersedes_id uuid UNIQUE,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(supersedes_id) REFERENCES commerce.campaigns(id));
CREATE INDEX campaign_schedule ON commerce.campaigns(branch_id,starts_at,ends_at,priority);
CREATE TABLE commerce.pricing_policies(branch_id uuid PRIMARY KEY,organization_id uuid NOT NULL,max_auto_discount_bps integer NOT NULL CHECK(max_auto_discount_bps BETWEEN 0 AND 10000),allow_coupon_stack boolean NOT NULL,FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"));
CREATE TABLE commerce.loyalty_policies(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public."Organization"(id),version integer NOT NULL CHECK(version>0),starts_at timestamptz NOT NULL,spend_per_point numeric(19,4) NOT NULL CHECK(spend_per_point>0),redemption_value numeric(19,4) NOT NULL CHECK(redemption_value>0),max_redemption_bps integer NOT NULL CHECK(max_redemption_bps BETWEEN 0 AND 10000),expiry_days integer NOT NULL CHECK(expiry_days BETWEEN 1 AND 3650),retention_days integer NOT NULL CHECK(retention_days BETWEEN 1 AND 3650),tiers jsonb NOT NULL,UNIQUE(organization_id,version));
CREATE TABLE commerce.members(customer_id uuid PRIMARY KEY,organization_id uuid NOT NULL,consent boolean NOT NULL,consent_reference varchar(200) NOT NULL,retention_until timestamptz NOT NULL,anonymized_at timestamptz,FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id));
CREATE TABLE commerce.points_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,customer_id uuid NOT NULL,sale_id uuid,source_id uuid NOT NULL,kind varchar(16) NOT NULL CHECK(kind IN ('earn','redeem','expire','refund_earn','refund_redeem','legacy')),points bigint NOT NULL CHECK(points<>0),value numeric(19,4) NOT NULL DEFAULT 0 CHECK(value>=0),policy_id uuid,expires_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(organization_id,source_id,kind),FOREIGN KEY(customer_id,organization_id) REFERENCES retail.customers(id,organization_id),FOREIGN KEY(policy_id) REFERENCES commerce.loyalty_policies(id));
CREATE TABLE commerce.point_allocations(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,event_id uuid NOT NULL REFERENCES commerce.points_events(id),lot_id uuid NOT NULL REFERENCES commerce.points_events(id),points bigint NOT NULL CHECK(points>0),UNIQUE(event_id,lot_id));
CREATE INDEX points_member ON commerce.points_events(organization_id,customer_id,created_at);
CREATE INDEX points_sale ON commerce.points_events(sale_id,kind);
CREATE INDEX point_lot_consumption ON commerce.point_allocations(lot_id,event_id);
CREATE INDEX point_expiry_member ON commerce.points_events(organization_id,customer_id,expires_at,id) WHERE points>0;
CREATE TABLE commerce.refund_points(refund_id uuid PRIMARY KEY,organization_id uuid NOT NULL,sale_id uuid NOT NULL,earned_reversed bigint NOT NULL CHECK(earned_reversed>=0),redeemed_restored bigint NOT NULL CHECK(redeemed_restored>=0));
CREATE TABLE commerce.restored_lots(refund_id uuid NOT NULL,original_lot uuid NOT NULL REFERENCES commerce.points_events(id),event_id uuid NOT NULL UNIQUE REFERENCES commerce.points_events(id),points bigint NOT NULL CHECK(points>0),PRIMARY KEY(refund_id,original_lot));
DO $$DECLARE t text;BEGIN FOREACH t IN ARRAY ARRAY['tax_rules','campaigns','loyalty_policies','points_events','point_allocations','refund_points','restored_lots'] LOOP EXECUTE format('CREATE TRIGGER immutable_row BEFORE UPDATE OR DELETE ON commerce.%I FOR EACH ROW EXECUTE FUNCTION finance.immutable()',t);EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON commerce.%I FOR EACH STATEMENT EXECUTE FUNCTION finance.immutable()',t);END LOOP;END $$;
INSERT INTO public."Permission"(id,code) VALUES(gen_random_uuid(),'finance.periods.manage'),(gen_random_uuid(),'finance.ar.manage'),(gen_random_uuid(),'loyalty.manage'),(gen_random_uuid(),'promotions.manage') ON CONFLICT(code) DO NOTHING;
INSERT INTO public."RolePermission"("roleId","permissionId") SELECT r.id,p.id FROM public."Role" r CROSS JOIN public."Permission" p WHERE (r.code='system-owner' AND p.code IN ('finance.periods.manage','finance.ar.manage','loyalty.manage','promotions.manage')) OR (r.code='finance-manager' AND p.code IN ('finance.periods.manage','finance.ar.manage')) OR (r.code='head-office-administrator' AND p.code IN ('loyalty.manage','promotions.manage')) ON CONFLICT DO NOTHING;
COMMIT;
