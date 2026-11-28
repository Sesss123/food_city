BEGIN;
CREATE TABLE retail.branch_catalog (
  organization_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  product_id uuid NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_by uuid,
  PRIMARY KEY (branch_id, product_id),
  FOREIGN KEY (branch_id, organization_id) REFERENCES public."Branch"(id,"organizationId"),
  FOREIGN KEY (product_id, organization_id) REFERENCES retail.products(id,organization_id),
  FOREIGN KEY (created_by, organization_id) REFERENCES public."User"(id,"organizationId"),
  FOREIGN KEY (updated_by, organization_id) REFERENCES public."User"(id,"organizationId")
);
CREATE INDEX branch_catalog_lookup ON retail.branch_catalog(organization_id, branch_id, active, product_id);
INSERT INTO retail.branch_catalog(organization_id, branch_id, product_id)
SELECT b."organizationId", b.id, p.id FROM public."Branch" b
JOIN retail.products p ON p.organization_id=b."organizationId" AND p.active
ON CONFLICT (branch_id, product_id) DO NOTHING;
COMMIT;
