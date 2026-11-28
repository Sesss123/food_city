BEGIN;
CREATE TABLE retail.product_master (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 canonical_sku varchar(64) NOT NULL UNIQUE,
 name varchar(200) NOT NULL,
 unit varchar(8) NOT NULL CHECK (unit IN ('each','kg')),
 primary_barcode varchar(64) UNIQUE,
 active boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE retail.products ADD COLUMN master_product_id uuid;
ALTER TABLE retail.products ADD CONSTRAINT products_master_fk FOREIGN KEY(master_product_id) REFERENCES retail.product_master(id);
CREATE INDEX product_master_name_idx ON retail.product_master(lower(name));
CREATE INDEX products_master_idx ON retail.products(master_product_id);
COMMIT;
