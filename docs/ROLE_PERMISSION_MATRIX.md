# Role and permission matrix

Permission identifiers are defined in `apps/api/src/identity/catalog.ts` and enforced by server-side session/branch guards. The following is the default role blueprint; custom roles remain subject to grantor authority and cannot exceed the actor’s effective permissions.

| Role | Typical authority |
|---|---|
| System Owner | organization, security, roles, all branches, finance and operational administration |
| Security Administrator | users, sessions, MFA, devices, roles and audit; no business posting by default |
| Head Office Administrator | organization, branches, terminals, catalog, reports and staff administration |
| Finance Manager | finance posting/approval, tax, payables, statements and reconciliation |
| Accountant | journals, reports, reconciliation and controlled finance operations |
| Procurement Manager | suppliers, requisitions, purchase orders, GRNs and procurement approvals |
| Warehouse Manager | warehouse, bins, transfers, receiving, counts and stock adjustments |
| Branch Manager | assigned branch staff, terminal, inventory, shifts and branch reports |
| Supervisor | assigned-branch approvals, refunds and shift reconciliation within thresholds |
| Cashier | assigned terminal/branch shift, POS sale, permitted cash movements and receipt reprint |
| Warehouse Staff | assigned warehouse receiving, picking and movement execution |
| Auditor | read-only reports, audit and reconciliation evidence |
| IT Support | terminal/device diagnostics and revocation without granting business privileges |

Permission families include `organization.*`, `branch.*`, `terminal.*`, `staff.*`, `role.*`, `catalog.*`, `pricing.*`, `tax.*`, `inventory.*`, `procurement.*`, `pos.*`, `payment.*`, `refund.*`, `shift.*`, `finance.*`, `reports.*`, `audit.*`, and `security.*`. Branch and terminal context is evaluated server-side for every protected operation; UI hiding is not an authorization control.
