BEGIN;
CREATE TABLE retail.payment_reconciliation_records (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public."Organization"(id) ON DELETE RESTRICT,
 provider varchar(64) NOT NULL,
 provider_reference varchar(200) NOT NULL,
 attempt_id uuid,
 payment_id uuid,
 gross_amount numeric(19,4) NOT NULL CHECK(gross_amount>0),
 fee_amount numeric(19,4) NOT NULL DEFAULT 0 CHECK(fee_amount>=0),
 net_amount numeric(19,4) NOT NULL CHECK(net_amount>=0),
 status varchar(24) NOT NULL CHECK(status IN ('matched','missing_local','missing_provider','amount_mismatch','duplicate')),
 observed_at timestamptz NOT NULL DEFAULT now(),
 details jsonb NOT NULL DEFAULT '{}'::jsonb,
 UNIQUE(organization_id,provider,provider_reference)
);
CREATE INDEX payment_reconciliation_org_status ON retail.payment_reconciliation_records(organization_id,status,observed_at);
COMMIT;
