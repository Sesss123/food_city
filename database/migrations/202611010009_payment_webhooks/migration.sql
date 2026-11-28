BEGIN;
CREATE TABLE retail.payment_webhook_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), provider varchar(64) NOT NULL,
 event_id varchar(200) NOT NULL, organization_id uuid NOT NULL REFERENCES public."Organization"(id) ON DELETE RESTRICT,
 payload jsonb NOT NULL, signature varchar(200) NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
 processed_at timestamptz, status varchar(24) NOT NULL DEFAULT 'received', UNIQUE(provider,event_id)
);
CREATE INDEX payment_webhook_events_org_received ON retail.payment_webhook_events(organization_id,received_at);
COMMIT;
