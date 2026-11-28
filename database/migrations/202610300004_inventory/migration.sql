BEGIN;
CREATE SCHEMA inventory;
CREATE TABLE inventory.bins (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,
 code varchar(64) NOT NULL,name varchar(120) NOT NULL,kind varchar(16) NOT NULL CHECK(kind IN ('sellable','reserved','transit','quarantine','damaged')),
 system_bin boolean NOT NULL DEFAULT false,UNIQUE(branch_id,code),UNIQUE(id,branch_id,organization_id),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId")
);
CREATE TABLE inventory.sites (
 branch_id uuid PRIMARY KEY,organization_id uuid NOT NULL,is_warehouse boolean NOT NULL DEFAULT false,
 picking_policy varchar(4) NOT NULL DEFAULT 'FEFO' CHECK(picking_policy IN ('FIFO','FEFO')),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId")
);
CREATE TABLE inventory.product_policies (
 product_id uuid PRIMARY KEY,organization_id uuid NOT NULL,expiry_required boolean NOT NULL DEFAULT false,
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE inventory.units (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,product_id uuid NOT NULL,code varchar(32) NOT NULL,
 factor numeric(19,6) NOT NULL CHECK(factor>0),UNIQUE(product_id,code),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE inventory.lots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,product_id uuid NOT NULL,code varchar(100) NOT NULL,
 expires_on date,unit_cost numeric(19,4) CHECK(unit_cost>=0),received_at timestamptz NOT NULL DEFAULT now(),
 provenance varchar(16) NOT NULL CHECK(provenance IN ('grn','legacy','return','found')),source_event uuid NOT NULL,
 UNIQUE(id,organization_id,product_id),UNIQUE(organization_id,source_event,product_id,code),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE inventory.positions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,product_id uuid NOT NULL,bin_id uuid NOT NULL,lot_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL CHECK(quantity>=0),revision bigint NOT NULL DEFAULT 1,first_received_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(bin_id,lot_id),UNIQUE(id,organization_id),
 FOREIGN KEY(bin_id,branch_id,organization_id) REFERENCES inventory.bins(id,branch_id,organization_id),
 FOREIGN KEY(lot_id,organization_id,product_id) REFERENCES inventory.lots(id,organization_id,product_id)
);
CREATE TABLE inventory.movements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,product_id uuid NOT NULL,bin_id uuid NOT NULL,lot_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL CHECK(quantity<>0),unit_cost numeric(19,4),
 kind varchar(32) NOT NULL CHECK(kind IN ('opening','grn','sale','refund','transfer_pick','transfer_dispatch','transfer_receive','adjustment','stocktake','expiry','damage','release','transfer_loss')),
 source_event uuid NOT NULL,reference_id uuid NOT NULL,leg_key varchar(200) NOT NULL,origin_id uuid,actor_id uuid,request_id varchar(64) NOT NULL,
 approval_id uuid REFERENCES identity.approvals(id),reason varchar(300) NOT NULL,occurred_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,organization_id),UNIQUE(organization_id,kind,source_event,leg_key),
 FOREIGN KEY(bin_id,branch_id,organization_id) REFERENCES inventory.bins(id,branch_id,organization_id),
 FOREIGN KEY(lot_id,organization_id,product_id) REFERENCES inventory.lots(id,organization_id,product_id),
 FOREIGN KEY(origin_id,organization_id) REFERENCES inventory.movements(id,organization_id),
 FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE INDEX position_allocation ON inventory.positions(organization_id,branch_id,product_id,bin_id) WHERE quantity>0;
CREATE INDEX lot_expiry ON inventory.lots(organization_id,expires_on,received_at,id);
CREATE INDEX movement_history ON inventory.movements(organization_id,branch_id,occurred_at DESC,id);
CREATE INDEX movement_source ON inventory.movements(organization_id,kind,reference_id,product_id);
CREATE INDEX movement_returns ON inventory.movements(origin_id) WHERE origin_id IS NOT NULL;
CREATE TABLE inventory.commands (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL REFERENCES public."Organization"(id),source_event uuid NOT NULL,
 actor_id uuid NOT NULL,operation varchar(64) NOT NULL,request_hash char(64) NOT NULL,response jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id,source_event),FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE inventory.grns (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,supplier_reference varchar(150) NOT NULL,
 state varchar(16) NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','approved','receiving','received','canceled')),
 created_by uuid NOT NULL,approved_by uuid,created_at timestamptz NOT NULL DEFAULT now(),approved_at timestamptz,
 UNIQUE(id,organization_id),UNIQUE(organization_id,branch_id,supplier_reference),CHECK(approved_by IS NULL OR approved_by<>created_by),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(created_by,organization_id) REFERENCES public."User"(id,"organizationId"),FOREIGN KEY(approved_by,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE inventory.grn_lines (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,grn_id uuid NOT NULL,product_id uuid NOT NULL,
 entered_quantity numeric(19,3) NOT NULL CHECK(entered_quantity>0),unit_code varchar(32) NOT NULL,factor numeric(19,6) NOT NULL CHECK(factor>0),
 approved_quantity numeric(19,3) NOT NULL CHECK(approved_quantity>0),received_quantity numeric(19,3) NOT NULL DEFAULT 0 CHECK(received_quantity>=0 AND received_quantity<=approved_quantity),
 unit_cost numeric(19,4) NOT NULL CHECK(unit_cost>=0),UNIQUE(grn_id,product_id),UNIQUE(id,organization_id),
 FOREIGN KEY(grn_id,organization_id) REFERENCES inventory.grns(id,organization_id),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE inventory.receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,grn_id uuid NOT NULL,source_event uuid NOT NULL,
 actor_id uuid NOT NULL,details jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(organization_id,source_event),
 FOREIGN KEY(grn_id,organization_id) REFERENCES inventory.grns(id,organization_id),FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE inventory.transfers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,source_branch uuid NOT NULL,destination_branch uuid NOT NULL,
 state varchar(24) NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','approved','picked','in_transit','discrepancy','completed','completed_with_loss','canceled')),
 requested_by uuid NOT NULL,approved_by uuid,reason varchar(300) NOT NULL,pick_note varchar(300),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,organization_id),CHECK(source_branch<>destination_branch),CHECK(approved_by IS NULL OR approved_by<>requested_by),
 FOREIGN KEY(source_branch,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(destination_branch,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(requested_by,organization_id) REFERENCES public."User"(id,"organizationId"),FOREIGN KEY(approved_by,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE inventory.transfer_lines (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,transfer_id uuid NOT NULL,product_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL CHECK(quantity>0),picked_quantity numeric(19,3) NOT NULL DEFAULT 0 CHECK(picked_quantity>=0 AND picked_quantity<=quantity),
 UNIQUE(transfer_id,product_id),UNIQUE(id,organization_id),
 FOREIGN KEY(transfer_id,organization_id) REFERENCES inventory.transfers(id,organization_id),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE inventory.transfer_allocations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,transfer_id uuid NOT NULL,line_id uuid NOT NULL,product_id uuid NOT NULL,lot_id uuid NOT NULL,
 source_bin uuid NOT NULL,quantity numeric(19,3) NOT NULL CHECK(quantity>0),received_good numeric(19,3) NOT NULL DEFAULT 0,received_hold numeric(19,3) NOT NULL DEFAULT 0,lost_quantity numeric(19,3) NOT NULL DEFAULT 0,
 CHECK(received_good>=0 AND received_hold>=0 AND lost_quantity>=0 AND received_good+received_hold+lost_quantity<=quantity),UNIQUE(id,organization_id),
 FOREIGN KEY(transfer_id,organization_id) REFERENCES inventory.transfers(id,organization_id),FOREIGN KEY(line_id,organization_id) REFERENCES inventory.transfer_lines(id,organization_id),
 FOREIGN KEY(lot_id,organization_id,product_id) REFERENCES inventory.lots(id,organization_id,product_id)
);
CREATE TABLE inventory.transfer_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,transfer_id uuid NOT NULL,source_event uuid NOT NULL,actor_id uuid NOT NULL,
 details jsonb NOT NULL,note varchar(300) NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(organization_id,source_event),
 FOREIGN KEY(transfer_id,organization_id) REFERENCES inventory.transfers(id,organization_id),FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE inventory.counts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,bin_id uuid NOT NULL,
 kind varchar(8) NOT NULL CHECK(kind IN ('physical','cycle')),state varchar(16) NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','submitted','posted','canceled')),
 created_by uuid NOT NULL,reason varchar(300) NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),posted_at timestamptz,
 UNIQUE(id,organization_id),FOREIGN KEY(bin_id,branch_id,organization_id) REFERENCES inventory.bins(id,branch_id,organization_id),
 FOREIGN KEY(created_by,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE TABLE inventory.count_lines (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,count_id uuid NOT NULL,position_id uuid NOT NULL,
 expected_quantity numeric(19,3) NOT NULL CHECK(expected_quantity>=0),expected_revision bigint NOT NULL,counted_quantity numeric(19,3) CHECK(counted_quantity>=0),
 UNIQUE(count_id,position_id),FOREIGN KEY(count_id,organization_id) REFERENCES inventory.counts(id,organization_id),FOREIGN KEY(position_id,organization_id) REFERENCES inventory.positions(id,organization_id)
);
CREATE TABLE inventory.adjustments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,
 kind varchar(16) NOT NULL CHECK(kind IN ('adjustment','writeoff','release','transfer_loss','found')),
 state varchar(12) NOT NULL DEFAULT 'submitted' CHECK(state IN ('submitted','posted','canceled')),created_by uuid NOT NULL,
 details jsonb NOT NULL,reason varchar(300) NOT NULL,transfer_id uuid,created_at timestamptz NOT NULL DEFAULT now(),posted_at timestamptz,
 UNIQUE(id,organization_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(created_by,organization_id) REFERENCES public."User"(id,"organizationId"),FOREIGN KEY(transfer_id,organization_id) REFERENCES inventory.transfers(id,organization_id)
);
CREATE TABLE inventory.reorder_rules (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,product_id uuid NOT NULL,
 minimum numeric(19,3) NOT NULL CHECK(minimum>=0),target numeric(19,3) NOT NULL CHECK(target>minimum),source_branch uuid NOT NULL,
 UNIQUE(branch_id,product_id),CHECK(source_branch<>branch_id),FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(source_branch,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id)
);
CREATE TABLE inventory.replenishments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),organization_id uuid NOT NULL,branch_id uuid NOT NULL,source_branch uuid NOT NULL,product_id uuid NOT NULL,
 quantity numeric(19,3) NOT NULL CHECK(quantity>0),requested_by uuid NOT NULL,state varchar(12) NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','converted','canceled')),
 transfer_id uuid,created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(branch_id,organization_id) REFERENCES public."Branch"(id,"organizationId"),FOREIGN KEY(source_branch,organization_id) REFERENCES public."Branch"(id,"organizationId"),
 FOREIGN KEY(product_id,organization_id) REFERENCES retail.products(id,organization_id),FOREIGN KEY(requested_by,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(transfer_id,organization_id) REFERENCES inventory.transfers(id,organization_id)
);
CREATE UNIQUE INDEX replenishment_open ON inventory.replenishments(branch_id,product_id) WHERE state='requested';
CREATE INDEX grn_branch_state ON inventory.grns(organization_id,branch_id,state,created_at DESC);
CREATE INDEX transfer_source_state ON inventory.transfers(organization_id,source_branch,state,created_at DESC);
CREATE INDEX transfer_destination_state ON inventory.transfers(organization_id,destination_branch,state,created_at DESC);
CREATE INDEX transfer_allocation_document ON inventory.transfer_allocations(transfer_id,id);
CREATE INDEX count_branch ON inventory.counts(organization_id,branch_id,created_at DESC);
CREATE INDEX adjustment_branch ON inventory.adjustments(organization_id,branch_id,created_at DESC);
CREATE FUNCTION inventory.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Inventory history is immutable'; END $$;
CREATE TRIGGER movement_immutable BEFORE UPDATE OR DELETE ON inventory.movements FOR EACH ROW EXECUTE FUNCTION inventory.reject_mutation();
CREATE TRIGGER movement_no_truncate BEFORE TRUNCATE ON inventory.movements FOR EACH STATEMENT EXECUTE FUNCTION inventory.reject_mutation();
CREATE TRIGGER lot_immutable BEFORE UPDATE OR DELETE ON inventory.lots FOR EACH ROW EXECUTE FUNCTION inventory.reject_mutation();
CREATE TRIGGER receipt_immutable BEFORE UPDATE OR DELETE ON inventory.receipts FOR EACH ROW EXECUTE FUNCTION inventory.reject_mutation();
CREATE TRIGGER transfer_receipt_immutable BEFORE UPDATE OR DELETE ON inventory.transfer_receipts FOR EACH ROW EXECUTE FUNCTION inventory.reject_mutation();
CREATE TRIGGER command_immutable BEFORE UPDATE OR DELETE ON inventory.commands FOR EACH ROW EXECUTE FUNCTION inventory.reject_mutation();
CREATE FUNCTION inventory.validate_movement() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,inventory,retail AS $$
DECLARE l inventory.lots%ROWTYPE; b inventory.bins%ROWTYPE; original inventory.movements%ROWTYPE; returned numeric; today date;
BEGIN
 SELECT * INTO STRICT l FROM inventory.lots WHERE id=NEW.lot_id AND organization_id=NEW.organization_id AND product_id=NEW.product_id;
 SELECT * INTO STRICT b FROM inventory.bins WHERE id=NEW.bin_id AND branch_id=NEW.branch_id AND organization_id=NEW.organization_id;
 SELECT (now() AT TIME ZONE timezone)::date INTO today FROM public."Branch" WHERE id=NEW.branch_id;
 NEW.unit_cost:=l.unit_cost;
 IF NEW.kind='sale' AND (NEW.quantity>=0 OR b.kind<>'sellable' OR l.expires_on<today OR (l.expires_on IS NULL AND EXISTS(SELECT 1 FROM inventory.product_policies p WHERE p.product_id=NEW.product_id AND p.expiry_required))) THEN RAISE EXCEPTION 'Lot is not available for sale'; END IF;
 IF NEW.origin_id IS NOT NULL THEN
   SELECT * INTO STRICT original FROM inventory.movements WHERE id=NEW.origin_id AND organization_id=NEW.organization_id FOR UPDATE;
   IF NEW.kind<>'refund' OR NEW.quantity<=0 OR original.kind<>'sale' OR original.product_id<>NEW.product_id OR original.lot_id<>NEW.lot_id THEN RAISE EXCEPTION 'Invalid return provenance'; END IF;
   SELECT COALESCE(sum(quantity),0) INTO returned FROM inventory.movements WHERE origin_id=NEW.origin_id;
   IF returned+NEW.quantity> -original.quantity THEN RAISE EXCEPTION 'Return exceeds original allocation'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION inventory.project_movement() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,inventory,retail AS $$
DECLARE location_kind text;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('inventory:'||NEW.organization_id::text||':'||NEW.branch_id::text||':'||NEW.product_id::text,0));
 IF NEW.quantity<0 THEN
   UPDATE inventory.positions SET quantity=quantity+NEW.quantity,revision=revision+1,updated_at=now() WHERE bin_id=NEW.bin_id AND lot_id=NEW.lot_id AND quantity>= -NEW.quantity;
   IF NOT FOUND THEN RAISE EXCEPTION 'Insufficient lot stock' USING ERRCODE='23514'; END IF;
 ELSE
   INSERT INTO inventory.positions(organization_id,branch_id,product_id,bin_id,lot_id,quantity) VALUES(NEW.organization_id,NEW.branch_id,NEW.product_id,NEW.bin_id,NEW.lot_id,NEW.quantity)
   ON CONFLICT(bin_id,lot_id) DO UPDATE SET quantity=inventory.positions.quantity+excluded.quantity,revision=inventory.positions.revision+1,updated_at=now();
 END IF;
 SELECT kind INTO location_kind FROM inventory.bins WHERE id=NEW.bin_id;
 IF location_kind='sellable' THEN
   IF NEW.quantity<0 THEN
     UPDATE retail.stock SET quantity=quantity+NEW.quantity,updated_at=now() WHERE branch_id=NEW.branch_id AND product_id=NEW.product_id AND quantity>= -NEW.quantity;
     IF NOT FOUND THEN RAISE EXCEPTION 'Aggregate ledger projection mismatch'; END IF;
   ELSE
     INSERT INTO retail.stock(id,organization_id,branch_id,product_id,quantity) VALUES(gen_random_uuid(),NEW.organization_id,NEW.branch_id,NEW.product_id,NEW.quantity)
     ON CONFLICT(branch_id,product_id) DO UPDATE SET quantity=retail.stock.quantity+excluded.quantity,updated_at=now();
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER movement_validate BEFORE INSERT ON inventory.movements FOR EACH ROW EXECUTE FUNCTION inventory.validate_movement();
CREATE TRIGGER movement_project AFTER INSERT ON inventory.movements FOR EACH ROW EXECUTE FUNCTION inventory.project_movement();
-- Explicit migration cutover: carry balances, without inventing expiry, supplier batch or cost.
INSERT INTO inventory.sites(branch_id,organization_id) SELECT id,"organizationId" FROM public."Branch";
INSERT INTO inventory.bins(organization_id,branch_id,code,name,kind,system_bin)
 SELECT b."organizationId",b.id,k.code,k.name,k.kind,true FROM public."Branch" b CROSS JOIN (VALUES('SALES','Unallocated sales stock','sellable'),('PICKED','Picked and reserved','reserved'),('IN_TRANSIT','Goods in transit','transit'),('QUARANTINE','Inspection / expiry quarantine','quarantine'),('DAMAGED','Damaged stock','damaged')) AS k(code,name,kind);
CREATE TEMP TABLE inventory_cutover AS SELECT * FROM retail.stock WHERE quantity>0;
UPDATE retail.stock SET quantity=0;
INSERT INTO inventory.lots(id,organization_id,product_id,code,provenance,source_event)
 SELECT id,organization_id,product_id,'LEGACY-UNATTRIBUTED','legacy',id FROM inventory_cutover;
INSERT INTO inventory.movements(organization_id,branch_id,product_id,bin_id,lot_id,quantity,kind,source_event,reference_id,leg_key,request_id,reason)
 SELECT s.organization_id,s.branch_id,s.product_id,b.id,s.id,s.quantity,'opening',s.id,s.id,'cutover','migration-004','Carried from pre-lot stock; cost and expiry unknown' FROM inventory_cutover s JOIN inventory.bins b ON b.branch_id=s.branch_id AND b.code='SALES';
DROP TABLE inventory_cutover;
CREATE FUNCTION inventory.guard_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF pg_trigger_depth()<2 THEN RAISE EXCEPTION 'Balances are ledger projections; direct mutation is forbidden'; END IF; RETURN NEW; END $$;
CREATE TRIGGER position_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory.positions FOR EACH ROW EXECUTE FUNCTION inventory.guard_projection();
CREATE TRIGGER retail_balance_guard BEFORE INSERT OR UPDATE OR DELETE ON retail.stock FOR EACH ROW EXECUTE FUNCTION inventory.guard_projection();
CREATE TRIGGER position_no_truncate BEFORE TRUNCATE ON inventory.positions FOR EACH STATEMENT EXECUTE FUNCTION inventory.reject_mutation();
CREATE TRIGGER retail_balance_no_truncate BEFORE TRUNCATE ON retail.stock FOR EACH STATEMENT EXECUTE FUNCTION inventory.reject_mutation();
CREATE VIEW inventory.stock_detail AS
 SELECT p.*,b.code AS bin_code,b.name AS bin_name,b.kind,l.code AS lot_code,l.expires_on,l.received_at,l.unit_cost,l.provenance,r.sku,r.name,r.unit,
 CASE WHEN b.kind='sellable' AND (l.expires_on IS NULL OR l.expires_on >= (now() AT TIME ZONE br.timezone)::date) AND (NOT COALESCE(pp.expiry_required,false) OR l.expires_on IS NOT NULL) THEN p.quantity ELSE 0 END AS available_quantity,
 l.expires_on < (now() AT TIME ZONE br.timezone)::date AS expired,
 CASE WHEN l.unit_cost IS NULL THEN NULL ELSE round(p.quantity*l.unit_cost,4) END AS value
 FROM inventory.positions p JOIN inventory.bins b ON b.id=p.bin_id JOIN inventory.lots l ON l.id=p.lot_id JOIN retail.products r ON r.id=p.product_id JOIN public."Branch" br ON br.id=p.branch_id LEFT JOIN inventory.product_policies pp ON pp.product_id=p.product_id;
CREATE VIEW inventory.availability AS SELECT organization_id,branch_id,product_id,sum(available_quantity) AS quantity,sum(quantity) AS physical_quantity,
 sum(CASE WHEN kind='reserved' THEN quantity ELSE 0 END) AS reserved_quantity,sum(CASE WHEN kind='transit' THEN quantity ELSE 0 END) AS transit_quantity,
 sum(CASE WHEN kind IN ('quarantine','damaged') THEN quantity ELSE 0 END) AS held_quantity FROM inventory.stock_detail GROUP BY organization_id,branch_id,product_id;
CREATE FUNCTION inventory.guard_transfer_state() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.state<>OLD.state AND NOT ((OLD.state='requested' AND NEW.state IN ('approved','canceled')) OR (OLD.state='approved' AND NEW.state IN ('picked','canceled')) OR (OLD.state='picked' AND NEW.state='in_transit') OR (OLD.state='in_transit' AND NEW.state IN ('discrepancy','completed')) OR (OLD.state='discrepancy' AND NEW.state IN ('discrepancy','completed','completed_with_loss'))) THEN RAISE EXCEPTION 'Invalid transfer transition'; END IF;
 IF NEW.source_branch<>OLD.source_branch OR NEW.destination_branch<>OLD.destination_branch OR NEW.requested_by<>OLD.requested_by THEN RAISE EXCEPTION 'Transfer identity is immutable'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER transfer_state_guard BEFORE UPDATE ON inventory.transfers FOR EACH ROW EXECUTE FUNCTION inventory.guard_transfer_state();
CREATE FUNCTION inventory.guard_grn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.branch_id<>OLD.branch_id OR NEW.supplier_reference<>OLD.supplier_reference OR NEW.created_by<>OLD.created_by THEN RAISE EXCEPTION 'Approved document identity cannot change'; END IF;
 IF NEW.state<>OLD.state AND NOT ((OLD.state='draft' AND NEW.state IN ('approved','canceled')) OR (OLD.state='approved' AND NEW.state IN ('receiving','received','canceled')) OR (OLD.state='receiving' AND NEW.state='received')) THEN RAISE EXCEPTION 'Invalid GRN transition'; END IF;
 IF NEW.state IN ('approved','receiving','received') AND (NEW.approved_by IS NULL OR NEW.approved_at IS NULL OR NEW.approved_by=NEW.created_by) THEN RAISE EXCEPTION 'Independent GRN approval required'; END IF;
 IF OLD.approved_by IS NOT NULL AND NEW.approved_by IS DISTINCT FROM OLD.approved_by THEN RAISE EXCEPTION 'Approval identity is immutable'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER grn_state_guard BEFORE UPDATE ON inventory.grns FOR EACH ROW EXECUTE FUNCTION inventory.guard_grn();
CREATE FUNCTION inventory.guard_document_line() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_TABLE_NAME='grn_lines' THEN
   IF (to_jsonb(NEW)-'received_quantity')<>(to_jsonb(OLD)-'received_quantity') OR NEW.received_quantity<OLD.received_quantity THEN RAISE EXCEPTION 'GRN line snapshot is immutable'; END IF;
 ELSIF TG_TABLE_NAME='transfer_lines' THEN
   IF (to_jsonb(NEW)-'picked_quantity')<>(to_jsonb(OLD)-'picked_quantity') THEN RAISE EXCEPTION 'Transfer request quantity is immutable'; END IF;
 ELSIF TG_TABLE_NAME='transfer_allocations' THEN
   IF (to_jsonb(NEW)-ARRAY['received_good','received_hold','lost_quantity'])<>(to_jsonb(OLD)-ARRAY['received_good','received_hold','lost_quantity']) OR NEW.received_good<OLD.received_good OR NEW.received_hold<OLD.received_hold OR NEW.lost_quantity<OLD.lost_quantity THEN RAISE EXCEPTION 'Transfer allocations cannot be overwritten'; END IF;
 ELSE
   IF (to_jsonb(NEW)-'counted_quantity')<>(to_jsonb(OLD)-'counted_quantity') OR NOT EXISTS(SELECT 1 FROM inventory.counts WHERE id=NEW.count_id AND state='draft') THEN RAISE EXCEPTION 'Count snapshot is immutable after submission'; END IF;
 END IF;
 RETURN NEW; END $$;
CREATE TRIGGER grn_line_snapshot BEFORE UPDATE ON inventory.grn_lines FOR EACH ROW EXECUTE FUNCTION inventory.guard_document_line();
CREATE TRIGGER transfer_line_snapshot BEFORE UPDATE ON inventory.transfer_lines FOR EACH ROW EXECUTE FUNCTION inventory.guard_document_line();
CREATE TRIGGER transfer_allocation_snapshot BEFORE UPDATE ON inventory.transfer_allocations FOR EACH ROW EXECUTE FUNCTION inventory.guard_document_line();
CREATE TRIGGER count_line_snapshot BEFORE UPDATE ON inventory.count_lines FOR EACH ROW EXECUTE FUNCTION inventory.guard_document_line();
CREATE FUNCTION inventory.guard_control_document() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF (to_jsonb(NEW)-ARRAY['state','posted_at'])<>(to_jsonb(OLD)-ARRAY['state','posted_at']) THEN RAISE EXCEPTION 'Control document evidence is immutable'; END IF;
 IF NEW.state<>OLD.state AND NOT ((OLD.state='draft' AND NEW.state IN ('submitted','canceled')) OR (OLD.state='submitted' AND NEW.state IN ('posted','canceled'))) THEN RAISE EXCEPTION 'Invalid inventory control transition'; END IF;
 RETURN NEW; END $$;
CREATE TRIGGER count_evidence_guard BEFORE UPDATE ON inventory.counts FOR EACH ROW EXECUTE FUNCTION inventory.guard_control_document();
CREATE TRIGGER adjustment_evidence_guard BEFORE UPDATE ON inventory.adjustments FOR EACH ROW EXECUTE FUNCTION inventory.guard_control_document();
CREATE TRIGGER legacy_stock_history_no_truncate BEFORE TRUNCATE ON retail.stock_movements FOR EACH STATEMENT EXECUTE FUNCTION inventory.reject_mutation();
CREATE UNIQUE INDEX grn_reference_normalized ON inventory.grns(organization_id,branch_id,lower(supplier_reference));
REVOKE ALL ON FUNCTION inventory.validate_movement(),inventory.project_movement() FROM PUBLIC;
REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON inventory.positions,retail.stock FROM PUBLIC;
COMMIT;
