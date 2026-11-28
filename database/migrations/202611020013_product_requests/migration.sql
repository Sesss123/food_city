BEGIN;
CREATE TABLE retail.product_master_requests (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public."Organization"(id),
 requester_id uuid NOT NULL,
 name varchar(200) NOT NULL,
 proposed_sku varchar(64) NOT NULL,
 barcode varchar(64),
 unit varchar(8) NOT NULL CHECK(unit IN ('each','kg')),
 description text,
 status varchar(16) NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','NEEDS_CHANGES','APPROVED','REJECTED')),
 reviewer_id uuid,
 reviewer_reason varchar(500),
 master_product_id uuid REFERENCES retail.product_master(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(requester_id,organization_id) REFERENCES public."User"(id,"organizationId"),
 FOREIGN KEY(reviewer_id,organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE INDEX product_master_requests_org_status ON retail.product_master_requests(organization_id,status,created_at DESC);
COMMIT;
