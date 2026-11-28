# Database ERD (current schema)

The authoritative schema is `database/schema.prisma`; migrations are under `database/migrations`. The principal relationships are:

```mermaid
erDiagram
  organizations ||--o{ branches : owns
  organizations ||--o{ users : contains
  organizations ||--o{ roles : defines
  users ||--o{ user_role_assignments : receives
  roles ||--o{ user_role_assignments : grants
  roles ||--o{ role_permissions : contains
  branches ||--o{ user_role_assignments : scopes
  branches ||--o{ terminals : hosts
  users ||--o{ user_sessions : opens
  users ||--o{ audit_events : acts
  organizations ||--o{ products : catalogs
  products ||--o{ barcodes : identifies
  products ||--o{ prices : versions
  branches ||--o{ prices : overrides
  branches ||--o{ stock_movements : records
  products ||--o{ stock_movements : moves
  branches ||--o{ shifts : operates
  terminals ||--o{ shifts : serves
  shifts ||--o{ sales : contains
  sales ||--o{ sale_lines : itemizes
  sales ||--o{ payments : settles
  sales ||--o{ refunds : reverses
  journals ||--o{ journal_lines : balances
  branches ||--o{ sync_events : originates
```

UUID primary keys, foreign keys, unique constraints, timezone-aware timestamps and indexes are defined in Prisma migrations. Posted sales, stock movements, journals and audit records are append-only by service policy; corrections use reversal/adjustment documents.
