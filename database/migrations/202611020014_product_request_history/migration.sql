BEGIN;
CREATE TABLE retail.product_master_request_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES retail.product_master_requests(id) ON DELETE RESTRICT, organization_id uuid NOT NULL REFERENCES public."Organization"(id), actor_id uuid NOT NULL, from_status varchar(16), to_status varchar(16) NOT NULL, reason varchar(500) NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(actor_id,organization_id) REFERENCES public."User"(id,"organizationId"));
CREATE INDEX product_request_events_request ON retail.product_master_request_events(request_id,created_at);
COMMIT;
