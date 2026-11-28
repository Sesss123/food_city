import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  InventoryApi,
  ProcurementApi,
  type ProcurementDocument,
} from "@retail/api-client";
import type { ProcurementCommand } from "@retail/api-client";
import { useIdentity } from "../identity.js";
import {
  ActionButton,
  OperationForm,
  DataTable,
  InventoryModal,
  CsvButton,
  inputClass,
  type FormField,
  type Run,
} from "../inventory/widgets.js";
import { PurchaseComposer } from "./composer.js";
type Row = Record<string, unknown>;
const columns = (...keys: string[]) =>
  keys.map((key) => ({ key, label: key.replaceAll("_", " ") }));
const f = (
  name: string,
  label: string,
  extra: Partial<FormField> = {},
): FormField => ({ name, label, ...extra });
export function ProcurementWorkbench() {
  const { api: identity, user } = useIdentity(),
    api = useMemo(() => new ProcurementApi(identity), [identity]),
    inventory = useMemo(() => new InventoryApi(identity), [identity]);
  const [branches, setBranches] = useState<
      Awaited<ReturnType<InventoryApi["branches"]>>
    >([]),
    [branch, setBranch] = useState(""),
    [tab, setTab] = useState("suppliers"),
    [kind, setKind] = useState("order"),
    [search, setSearch] = useState(""),
    [state, setState] = useState(""),
    [sort, setSort] = useState<"created" | "name" | "reference">("created"),
    [direction, setDirection] = useState<"asc" | "desc">("desc"),
    [page, setPage] = useState(1),
    [total, setTotal] = useState(0),
    [rows, setRows] = useState<Row[]>([]),
    [suppliers, setSuppliers] = useState<{ id: string; name: string }[]>([]),
    [products, setProducts] = useState<
      Awaited<ReturnType<InventoryApi["products"]>>
    >([]),
    [selected, setSelected] = useState<ProcurementDocument | null>(null),
    [supplier, setSupplier] = useState<Row | null>(null),
    [alerts, setAlerts] = useState<Row[]>([]),
    [version, setVersion] = useState(0),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [grn, setGrn] = useState<Awaited<
      ReturnType<InventoryApi["document"]>
    > | null>(null),
    [bins, setBins] = useState<Awaited<ReturnType<InventoryApi["bins"]>>>([]);
  const lock = useRef(false);
  const can = (permission: string) =>
    !!user &&
    (user.globalPermissions.includes(permission) ||
      (user.branchId === branch && user.permissions.includes(permission)));
  const run: Run = useCallback(async (work) => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (!navigator.onLine)
        throw Error(
          "Procurement writes require a connection. Retain the source event for retry.",
        );
      await work();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Operation failed");
      return false;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }, []);
  const reload = () => setVersion((v) => v + 1);
  useEffect(() => {
    let live = true;
    void inventory
      .branches()
      .then((data) => {
        if (live) {
          setBranches(data);
          setBranch((b) =>
            data.some((d) => d.id === b) ? b : (data[0]?.id ?? ""),
          );
        }
      })
      .catch((e) => setError(e.message));
    return () => {
      live = false;
    };
  }, [inventory]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    const timer = setTimeout(() => {
      void Promise.all([
        api.list("suppliers", {
          branchId: branch,
          q: search,
          limit: 100,
          sort: "name",
          direction: "asc",
        }),
        inventory.products(branch, search),
        inventory.bins(branch),
        api.notifications(branch),
      ])
        .then(([s, p, b, a]) => {
          if (live) {
            setSuppliers(
              s.items.map((r) => ({ id: String(r.id), name: String(r.name) })),
            );
            setProducts(p);
            setBins(b);
            setAlerts(a);
          }
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, inventory, branch, search, version]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    setRows([]);
    setTotal(0);
    const timer = setTimeout(() => {
      if (["performance", "suggestions"].includes(tab))
        void api
          .report(tab as "performance" | "suggestions", branch)
          .then((data) => {
            if (live) {
              setRows(data);
              setTotal(data.length);
            }
          })
          .catch((e) => {
            if (live) setError(e.message);
          });
      else if (tab !== "create" && tab !== "setup")
        void api
          .list(tab as "suppliers" | "documents" | "agreements" | "payables", {
            branchId: branch,
            q: search,
            page,
            limit: 25,
            sort,
            direction,
            ...(tab === "documents"
              ? { kind: kind as "order", ...(state ? { state } : {}) }
              : {}),
          })
          .then((data) => {
            if (live) {
              setRows(data.items);
              setTotal(data.total);
            }
          })
          .catch((e) => {
            if (live) setError(e.message);
          });
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, branch, tab, search, page, sort, direction, kind, state, version]);
  useEffect(() => {
    setPage(1);
  }, [branch, tab, search, sort, direction, kind, state]);
  useEffect(() => {
    setGrn(null);
  }, [selected?.id]);
  const mutate = async (
    action: ProcurementCommand,
    body: unknown,
    id?: string,
  ) => {
    const result = await api.command(action, body, id);
    setNotice(
      "Recorded " +
        action +
        " · " +
        result.id +
        (result.state ? " · " + result.state : ""),
    );
    reload();
    if (selected) setSelected(await api.document(selected.id));
    return result;
  };
  const form = (
    title: string,
    fields: FormField[],
    submit: string,
    action: (v: Record<string, string>, event: string) => Promise<void>,
  ) => (
    <OperationForm
      key={title + branch + String(supplier?.version ?? "")}
      title={title}
      fields={fields}
      submit={submit}
      run={run}
      busy={busy}
      onSubmit={action}
    />
  );
  const options = suppliers.map((s) => ({ value: s.id, label: s.name })),
    productOptions = products.map((p) => ({
      value: p.id,
      label: p.sku + " · " + p.name,
    }));
  const download = async (id: string) => {
    const file = await api.file(id),
      bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0)),
      url = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  if (
    !user ||
    ![
      "purchases.read",
      "purchases.manage",
      "warehouse.read",
      "finance.read",
    ].some((p) => user.permissions.includes(p))
  )
    return <p role="alert">Procurement access is not granted.</p>;
  return (
    <div className="space-y-5 text-slate-800">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mb-2 text-[10px] font-bold uppercase tracking-[.2em] text-emerald-700">
            Retailcore / Procurement & payables
          </p>
          <h2 className="text-3xl font-semibold">Purchasing operations</h2>
          <p className="mt-2 text-xs text-slate-500">
            Approved commitments. Verified receipts. Reconciled liabilities.
          </p>
        </div>
        <label className="text-xs">
          Branch
          <select
            className={inputClass}
            value={branch}
            disabled={busy || !!selected || !!supplier}
            onChange={(e) => setBranch(e.target.value)}
          >
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      </header>
      <div className="flex flex-wrap items-center justify-between rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs">
        <span>{alerts.length} pending approvals visible to your authority</span>
        <div className="flex flex-wrap gap-2">
          {alerts.slice(0, 5).map((a) => (
            <button
              className="rounded border border-amber-300 px-3 py-2"
              key={String(a.id)}
              onClick={() =>
                void run(async () =>
                  setSelected(await api.document(String(a.id))),
                )
              }
            >
              {String(a.reference)} · {String(a.permission)}
            </button>
          ))}
        </div>
        <a
          href="/step-up"
          target="_blank"
          rel="noreferrer"
          className="underline"
        >
          Verify privileged access ↗
        </a>
      </div>
      {error && (
        <p
          role="alert"
          className="rounded-lg bg-red-50 p-4 text-sm text-red-800"
        >
          {error} Refresh the document and inspect evidence before retrying.
        </p>
      )}
      {notice && (
        <p
          role="status"
          className="rounded-lg bg-emerald-50 p-3 text-xs text-emerald-900"
        >
          {notice}
        </p>
      )}
      <nav aria-label="Procurement modules" className="flex flex-wrap gap-2">
        {[
          "suppliers",
          "agreements",
          "documents",
          "create",
          "payables",
          "performance",
          "suggestions",
          "setup",
        ]
          .filter((t) => !["payables"].includes(t) || can("finance.read"))
          .map((t) => (
            <button
              key={t}
              className={
                "min-h-10 rounded-lg px-4 text-xs font-semibold " +
                (t === tab
                  ? "bg-slate-900 text-white"
                  : "border border-slate-200 bg-white")
              }
              onClick={() => setTab(t)}
            >
              {t.charAt(0).toUpperCase() + t.slice(1)}
            </button>
          ))}
      </nav>
      <div className="flex flex-wrap gap-3">
        <input
          className={inputClass + " max-w-xs"}
          aria-label="Procurement search"
          placeholder="Search supplier, reference or product…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {tab === "documents" && (
          <>
            <select
              aria-label="Document kind"
              className={inputClass + " max-w-44"}
              value={kind}
              onChange={(e) => setKind(e.target.value)}
            >
              {[
                "requisition",
                "order",
                "invoice",
                "return",
                "credit",
                "payment",
              ]
                .filter(
                  (k) =>
                    !["invoice", "credit", "payment"].includes(k) ||
                    can("finance.read"),
                )
                .map((k) => (
                  <option key={k}>{k}</option>
                ))}
            </select>
            <select
              aria-label="Document status"
              className={inputClass + " max-w-44"}
              value={state}
              onChange={(e) => setState(e.target.value)}
            >
              <option value="">All statuses</option>
              {[
                "draft",
                "pending",
                "approved",
                "disputed",
                "matched",
                "posted",
                "settled",
                "rejected",
                "canceled",
                "superseded",
              ].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </>
        )}
        <select
          aria-label="Procurement sort"
          className={inputClass + " max-w-40"}
          value={sort}
          onChange={(e) => setSort(e.target.value as typeof sort)}
        >
          <option value="created">Created</option>
          <option value="name">Name</option>
          <option value="reference">Reference</option>
        </select>
        <button
          className="rounded border px-3 text-xs"
          onClick={() => setDirection((d) => (d === "asc" ? "desc" : "asc"))}
        >
          {direction === "asc" ? "Ascending" : "Descending"}
        </button>
        <button
          className="rounded border px-3 text-xs"
          onClick={reload}
          disabled={busy}
        >
          Refresh
        </button>
        <CsvButton rows={rows} name={"procurement-" + tab} />
      </div>
      {!["create", "setup"].includes(tab) && (
        <>
          <DataTable
            rows={rows}
            columns={
              tab === "suppliers"
                ? columns("code", "name", "payment_days", "active")
                : tab === "agreements"
                  ? columns(
                      "supplier",
                      "sku",
                      "supplier_sku",
                      "unit_cost",
                      "minimum_quantity",
                      "starts_on",
                      "ends_on",
                    )
                  : tab === "documents"
                    ? columns(
                        "reference",
                        "supplier",
                        "state",
                        "total",
                        "expected_on",
                        "due_on",
                      )
                    : tab === "payables"
                      ? columns(
                          "supplier",
                          "reference",
                          "amount",
                          "outstanding",
                          "due_on",
                        )
                      : (rows[0] ? Object.keys(rows[0]) : ["name"]).map(
                          (key) => ({ key, label: key.replaceAll("_", " ") }),
                        )
            }
            {...(tab === "documents"
              ? {
                  onSelect: (row: Row) =>
                    void run(async () =>
                      setSelected(await api.document(String(row.id))),
                    ),
                }
              : tab === "suppliers"
                ? {
                    onSelect: (row: Row) =>
                      void run(async () =>
                        setSupplier(await api.supplier(String(row.id), branch)),
                      ),
                  }
                : {})}
          />
          <div className="flex items-center justify-between text-xs">
            <button
              disabled={page <= 1 || busy}
              onClick={() => setPage((p) => p - 1)}
              className="min-h-10 rounded border px-4"
            >
              Previous
            </button>
            <span>
              {total} records · Page {page} · reports capped at 1,000 rows
            </span>
            <button
              disabled={
                page * 25 >= total ||
                busy ||
                ["performance", "suggestions"].includes(tab)
              }
              onClick={() => setPage((p) => p + 1)}
              className="min-h-10 rounded border px-4"
            >
              Next
            </button>
          </div>
        </>
      )}
      {tab === "create" && (
        <PurchaseComposer
          key={branch}
          api={api}
          branch={branch}
          suppliers={suppliers}
          products={products}
          run={run}
          busy={busy}
          done={() => {
            setNotice(
              "Draft saved. Submit through Documents for independent approval.",
            );
            reload();
          }}
        />
      )}
      {tab === "suppliers" &&
        can("purchases.manage") &&
        form(
          "Add supplier profile",
          [
            f("code", "Supplier code"),
            f("name", "Supplier name"),
            f("address", "Address", { type: "textarea", required: false }),
            f("taxReference", "Tax reference", { required: false }),
            f("paymentDays", "Payment terms in days", { type: "number" }),
          ],
          "Create supplier",
          async (v, event) => {
            await mutate("supplier", {
              branchId: branch,
              sourceEvent: event,
              ...v,
              paymentDays: Number(v.paymentDays),
              active: true,
            });
          },
        )}
      {tab === "agreements" &&
        can("purchases.manage") &&
        form(
          "Append supplier product / price agreement",
          [
            f("supplierId", "Supplier", { type: "select", options }),
            f("productId", "Product", {
              type: "select",
              options: productOptions,
            }),
            f("supplierSku", "Supplier product code"),
            f("unitCost", "Cost per base unit · LKR", { type: "number" }),
            f("minimumQuantity", "Minimum base quantity", { type: "number" }),
            f("leadDays", "Lead time days", { type: "number" }),
            f("startsOn", "Effective from", { type: "date" }),
            f("endsOn", "Effective to", { type: "date" }),
          ],
          "Preserve new price agreement",
          async (v, event) => {
            await mutate("agreement", {
              ...v,
              branchId: branch,
              sourceEvent: event,
              leadDays: Number(v.leadDays),
            });
          },
        )}
      {tab === "setup" &&
        can("settings.manage") &&
        form(
          "Branch purchasing approval policy",
          [
            f(
              "quantityToleranceBps",
              "Approved quantity tolerance basis points",
              { type: "number" },
            ),
            f("highThreshold", "Additional approval threshold · LKR", {
              type: "number",
            }),
          ],
          "Set explicit two-level policy",
          async (v, event) => {
            await mutate("policy", {
              branchId: branch,
              sourceEvent: event,
              quantityToleranceBps: Number(v.quantityToleranceBps),
              steps: [
                { minimum: "0", permission: "purchases.approve" },
                {
                  minimum: v.highThreshold,
                  permission: "purchases.approve.high",
                },
              ],
            });
          },
        )}
      {tab === "suggestions" && (
        <p className="text-xs text-slate-500">
          Suggestions use reorder targets less available stock and open PO
          commitments. Supplier agreements and minimum quantities are shown for
          review; no supplier order is sent automatically.
        </p>
      )}
      {supplier && (
        <InventoryModal
          title={"Supplier " + String(supplier.name)}
          onClose={() => {
            if (!busy) setSupplier(null);
          }}
        >
          <DataTable
            rows={
              Array.isArray(supplier.contacts)
                ? (supplier.contacts as Row[])
                : []
            }
            columns={columns("name", "email", "phone", "position")}
          />
          {can("purchases.manage") && (
            <>
              {form(
                "Revise supplier profile",
                [
                  f("code", "Immutable supplier code", {
                    value: String(supplier.code),
                  }),
                  f("name", "Name", { value: String(supplier.name) }),
                  f("address", "Address", {
                    value: String(supplier.address),
                    required: false,
                  }),
                  f("taxReference", "Tax reference", {
                    value: String(supplier.tax_reference),
                    required: false,
                  }),
                  f("paymentDays", "Payment terms days", {
                    value: String(supplier.payment_days),
                    type: "number",
                  }),
                  f("active", "Status", {
                    type: "select",
                    value: String(supplier.active),
                    options: [
                      { value: "true", label: "Active" },
                      { value: "false", label: "Inactive" },
                    ],
                  }),
                ],
                "Save profile revision",
                async (v, event) => {
                  await mutate(
                    "supplier",
                    {
                      ...v,
                      branchId: branch,
                      sourceEvent: event,
                      version: supplier.version,
                      paymentDays: Number(v.paymentDays),
                      active: v.active === "true",
                    },
                    String(supplier.id),
                  );
                  setSupplier(await api.supplier(String(supplier.id), branch));
                },
              )}
              {form(
                "Add supplier contact",
                [
                  f("name", "Name"),
                  f("email", "Email", { required: false }),
                  f("phone", "Phone", { required: false }),
                  f("position", "Position", { required: false }),
                ],
                "Add contact",
                async (v, event) => {
                  await mutate("contact", {
                    ...v,
                    email: v.email || null,
                    phone: v.phone || null,
                    branchId: branch,
                    sourceEvent: event,
                    supplierId: supplier.id,
                  });
                  setSupplier(await api.supplier(String(supplier.id), branch));
                },
              )}
            </>
          )}
          <DataTable
            rows={
              Array.isArray(supplier.history) ? (supplier.history as Row[]) : []
            }
            columns={columns("created_at", "snapshot")}
          />
        </InventoryModal>
      )}
      {selected && (
        <InventoryModal
          title={String(selected.reference) + " · " + selected.state}
          onClose={() => {
            if (!busy) setSelected(null);
          }}
        >
          <p className="mb-4 break-all text-xs">
            Document {selected.id} · Parent {String(selected.parent_id ?? "—")}{" "}
            · LKR {String(selected.total)}
          </p>
          <DataTable
            rows={selected.lines}
            columns={columns(
              "id",
              "sku",
              "name",
              "quantity",
              "unit_cost",
              "tax_bps",
              "total",
              "position_id",
            )}
          />
          <div className="my-4 flex flex-wrap gap-3">
            {selected.state === "draft" && selected.kind !== "invoice" && (
              <ActionButton
                busy={busy}
                run={run}
                action={async (event) => {
                  await mutate(
                    "submit",
                    { branchId: branch, sourceEvent: event },
                    selected.id,
                  );
                }}
              >
                Submit for approval
              </ActionButton>
            )}
            {selected.kind === "invoice" &&
              ["draft", "disputed", "matched"].includes(selected.state) &&
              can("finance.post") && (
                <ActionButton
                  busy={busy}
                  run={run}
                  action={async (event) => {
                    await mutate(
                      "match",
                      { branchId: branch, sourceEvent: event },
                      selected.id,
                    );
                  }}
                >
                  Run three-way matching
                </ActionButton>
              )}
            {((selected.kind === "invoice" && selected.state === "matched") ||
              (["return", "credit"].includes(selected.kind) &&
                selected.state === "approved")) && (
              <ActionButton
                busy={busy}
                run={run}
                action={async (event) => {
                  await mutate(
                    "post",
                    { branchId: branch, sourceEvent: event },
                    selected.id,
                  );
                }}
              >
                Post verified document
              </ActionButton>
            )}
            {selected.kind === "order" && selected.state === "approved" && (
              <ActionButton
                busy={busy}
                run={run}
                action={async (event) => {
                  const file = await mutate(
                    "pdf",
                    { branchId: branch, sourceEvent: event },
                    selected.id,
                  );
                  await download(file.id);
                }}
              >
                Generate approved PO PDF
              </ActionButton>
            )}
          </div>
          {selected.state === "pending" &&
            form(
              "Approval decision",
              [
                f("approved", "Decision", {
                  type: "select",
                  options: [
                    { value: "true", label: "Approve current level" },
                    { value: "false", label: "Reject" },
                  ],
                }),
                f("note", "Review evidence / reason", { type: "textarea" }),
              ],
              "Record independent decision",
              async (v, event) => {
                await mutate(
                  "decide",
                  {
                    branchId: branch,
                    sourceEvent: event,
                    approved: v.approved === "true",
                    note: v.note,
                  },
                  selected.id,
                );
              },
            )}
          {selected.kind === "order" &&
            selected.state === "approved" &&
            can("warehouse.transfers.create") &&
            form(
              "Prepare partial delivery GRN",
              [
                f("deliveryReference", "Supplier delivery reference"),
                f("expectedOn", "Expected delivery date", {
                  type: "date",
                  required: false,
                }),
                f("orderLineId", "PO line", {
                  type: "select",
                  options: selected.lines.map((l) => ({
                    value: String(l.id),
                    label: String(l.sku) + " · " + String(l.quantity),
                  })),
                }),
                f("quantity", "Actual planned base quantity", {
                  type: "number",
                }),
              ],
              "Create linked approved GRN",
              async (v, event) => {
                const result = await mutate(
                  "delivery",
                  {
                    branchId: branch,
                    sourceEvent: event,
                    deliveryReference: v.deliveryReference,
                    expectedOn: v.expectedOn || null,
                    lines: [
                      { orderLineId: v.orderLineId, quantity: v.quantity },
                    ],
                  },
                  selected.id,
                );
                setGrn(await inventory.document("grns", String(result.grnId)));
              },
            )}
          {Array.isArray(selected.deliveries) && (
            <DataTable
              rows={selected.deliveries as Row[]}
              columns={columns("delivery_reference", "grn_id", "state")}
              onSelect={(row) =>
                void run(async () =>
                  setGrn(await inventory.document("grns", String(row.grn_id))),
                )
              }
            />
          )}
          {selected.kind === "order" &&
            selected.state === "approved" &&
            can("purchases.approve") &&
            form(
              "Reconcile short or undelivered GRN",
              [
                f("grnId", "GRN to close", {
                  type: "select",
                  options: Array.isArray(selected.deliveries)
                    ? (selected.deliveries as Row[])
                        .filter((d) =>
                          ["approved", "receiving"].includes(String(d.state)),
                        )
                        .map((d) => ({
                          value: String(d.grn_id),
                          label: String(d.delivery_reference),
                        }))
                    : [],
                }),
                f("reason", "Discrepancy evidence / cancellation reason", {
                  type: "textarea",
                }),
              ],
              "Close with actual quantities preserved",
              async (v, event) => {
                await mutate(
                  "delivery-close",
                  { branchId: branch, sourceEvent: event, ...v },
                  selected.id,
                );
                setGrn(null);
              },
            )}
          {grn &&
            form(
              "Post verified goods receipt",
              [
                f("lineId", "Approved GRN line", {
                  type: "select",
                  options: grn.lines.map((l) => ({
                    value: String(l.id),
                    label:
                      String(l.sku) +
                      " · received " +
                      String(l.received) +
                      " / " +
                      String(l.quantity),
                  })),
                }),
                f("quantity", "Received base quantity", { type: "number" }),
                f("lotCode", "Observed supplier lot"),
                f("expiresOn", "Expiry", { type: "date", required: false }),
                f("binId", "Receiving location", {
                  type: "select",
                  options: bins
                    .filter((b) => !["reserved", "transit"].includes(b.kind))
                    .map((b) => ({
                      value: b.id,
                      label: b.code + " · " + b.kind,
                    })),
                }),
              ],
              "Post to inventory ledger",
              async (v, event) => {
                await inventory.command(
                  "grn-receive",
                  {
                    sourceEvent: event,
                    items: [
                      {
                        lineId: v.lineId,
                        quantity: v.quantity,
                        lotCode: v.lotCode,
                        expiresOn: v.expiresOn || null,
                        binId: v.binId,
                      },
                    ],
                  },
                  grn.id,
                );
                setGrn(await inventory.document("grns", grn.id));
                reload();
                setNotice("Actual GRN receipt posted to inventory ledger.");
              },
            )}
          {["draft", "pending", "approved", "disputed"].includes(
            selected.state,
          ) &&
            form(
              "Documented cancellation",
              [f("reason", "Cancellation reason", { type: "textarea" })],
              "Cancel without deleting evidence",
              async (v, event) => {
                await mutate(
                  "cancel",
                  { branchId: branch, sourceEvent: event, reason: v.reason },
                  selected.id,
                );
              },
            )}
          {selected.kind === "payment" &&
            selected.state === "approved" &&
            can("finance.payments.record") &&
            form(
              "Record externally completed settlement",
              [
                f("externalReference", "Bank / cash settlement reference"),
                f("evidenceDocument", "Attached evidence document ID"),
                f("settledOn", "Actual settlement date", { type: "date" }),
              ],
              "Record settlement evidence",
              async (v, event) => {
                await mutate(
                  "settle",
                  { branchId: branch, sourceEvent: event, ...v },
                  selected.id,
                );
              },
            )}
          <label className="my-5 block text-xs">
            Attach PDF / text evidence (maximum 2 MB)
            <input
              type="file"
              accept="application/pdf,text/plain"
              disabled={busy}
              className={inputClass}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file)
                  void run(async () => {
                    if (file.size > 2097152)
                      throw Error("Attachment exceeds 2 MB");
                    const bytes = new Uint8Array(await file.arrayBuffer());
                    let binary = "";
                    for (const byte of bytes)
                      binary += String.fromCharCode(byte);
                    await mutate(
                      "upload",
                      {
                        branchId: branch,
                        sourceEvent: crypto.randomUUID(),
                        name: file.name,
                        mime: file.type,
                        base64: btoa(binary),
                      },
                      selected.id,
                    );
                  });
              }}
            />
          </label>
          <DataTable
            rows={selected.files}
            columns={columns("id", "name", "mime", "sha256")}
            onSelect={(row) => void run(() => download(String(row.id)))}
          />
          <h3 className="my-4 font-semibold">
            Approvals and matching evidence
          </h3>
          <DataTable
            rows={selected.decisions}
            columns={columns("step", "actor_id", "approved", "note")}
          />
          {Array.isArray(selected.matches) && (
            <DataTable
              rows={selected.matches as Row[]}
              columns={columns("created_at", "matched", "evidence")}
            />
          )}
          <DataTable
            rows={selected.events}
            columns={columns("created_at", "action", "note", "details")}
          />
        </InventoryModal>
      )}
    </div>
  );
}
