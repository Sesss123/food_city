BEGIN;
CREATE TABLE retail.categories (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 organization_id uuid NOT NULL REFERENCES public."Organization"(id),
 code varchar(64) NOT NULL,
 name varchar(200) NOT NULL,
 parent_id uuid,
 active boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(organization_id, code),
 UNIQUE(id, organization_id),
 FOREIGN KEY(parent_id, organization_id) REFERENCES retail.categories(id, organization_id)
);
ALTER TABLE retail.products ADD COLUMN category_id uuid;
ALTER TABLE retail.products ADD CONSTRAINT products_category_fk FOREIGN KEY(category_id, organization_id) REFERENCES retail.categories(id, organization_id);
CREATE INDEX categories_org_name ON retail.categories(organization_id, lower(name));
COMMIT;
