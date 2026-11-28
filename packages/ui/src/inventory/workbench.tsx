import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  InventoryApi,
  type InventoryAction,
  type InventoryDocument,
  type InventoryReport,
  type InventoryStockRow,
} from "@retail/api-client";
import { useIdentity } from "../identity.js";
import {
  OperationForm,
  ActionButton,
  DataTable,
  InventoryModal,
  CsvButton,
  inputClass,
  type FormField,
  type Run,
} from "./widgets.js";
type Tab =
  | "overview"
  | "stock"
  | "receiving"
  | "transfers"
  | "counts"
  | "adjustments"
  | "expiry"
  | "history"
  | "reports"
  | "setup";
type Row = Record<string, unknown>;
const columns = (...names: string[]) =>
  names.map((name) => ({
    key: name,
    label: name.replace(/([A-Z])/g, " $1").replaceAll("_", " "),
  }));
const options = (
  items: { id: string; name?: string; sku?: string; code?: string }[],
) =>
  items.map((i) => ({
    value: i.id,
    label: [i.sku ?? i.code, i.name].filter(Boolean).join(" · "),
  }));
export function InventoryWorkbench() {
  const [branchesLoading, setBranchesLoading] = useState(true);
  const [branchesFailed, setBranchesFailed] = useState(false);
  const { api: identity, user } = useIdentity(),
    api = useMemo(() => new InventoryApi(identity), [identity]);
  const [tab, setTab] = useState<Tab>("overview"),
    [branches, setBranches] = useState<
      Awaited<ReturnType<InventoryApi["branches"]>>
    >([]),
    [directory, setDirectory] = useState<
      Awaited<ReturnType<InventoryApi["branches"]>>
    >([]),
    [branch, setBranch] = useState(""),
    [bins, setBins] = useState<Awaited<ReturnType<InventoryApi["bins"]>>>([]),
    [products, setProducts] = useState<
      Awaited<ReturnType<InventoryApi["products"]>>
    >([]),
    [search, setSearch] = useState(""),
    [version, setVersion] = useState(0);
  const [dashboard, setDashboard] = useState<Awaited<
      ReturnType<InventoryApi["dashboard"]>
    > | null>(null),
    [stock, setStock] = useState<Awaited<ReturnType<InventoryApi["stock"]>>>({
      items: [],
      next: null,
    }),
    [history, setHistory] = useState<
      Awaited<ReturnType<InventoryApi["movements"]>>
    >({ items: [], next: null }),
    [replenishments, setReplenishments] = useState<Row[]>([]),
    [records, setRecords] = useState<Row[]>([]),
    [reportRows, setReportRows] = useState<Row[]>([]),
    [reportType, setReportType] = useState<InventoryReport>("valuation"),
    [days, setDays] = useState("30");
  const [selected, setSelected] = useState<{
      kind: "grns" | "transfers" | "counts" | "adjustments";
      doc: InventoryDocument;
    } | null>(null),
    [stockDetail, setStockDetail] = useState<InventoryStockRow | null>(null),
    [detailHistory, setDetailHistory] = useState<Row[]>([]),
    [approvalId, setApprovalId] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [lastRead, setLastRead] = useState("");
  const busyRef = useRef(false);
  const can = useCallback(
    (permission: string, branchId = branch) =>
      !!user &&
      (user.globalPermissions.includes(permission) ||
        (user.branchId === branchId && user.permissions.includes(permission))),
    [user, branch],
  );
  const run: Run = useCallback(async (work) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      if (!navigator.onLine)
        throw new Error(
          "Offline inventory writes are disabled. Retain the source-event ID and retry while connected.",
        );
      await work();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Operation failed");
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);
  const mutate = useCallback(
    async (action: InventoryAction, body: unknown, id?: string) => {
      const result = await api.command(action, body, id);
      setNotice(
        "Recorded " +
          action +
          " · " +
          result.id +
          (result.state ? " · " + result.state : ""),
      );
      setVersion((v) => v + 1);
      if (action.endsWith("-approval")) setApprovalId(result.id);
      return result;
    },
    [api],
  );
  useEffect(() => {
    let live = true;
    setBranchesLoading(true);
    setBranchesFailed(false);
    void api
      .branches()
      .then(async (list) => {
        if (!live) return;
        setBranches(list);
        setBranch((current) =>
          list.some((b) => b.id === current) ? current : (list[0]?.id ?? ""),
        );
        if (user?.permissions.includes("warehouse.transfers.create")) {
          try {
            const full = await api.branches(true);
            if (live) setDirectory(full);
          } catch {
            if (live) setDirectory(list);
          }
        } else setDirectory(list);
      })
      .catch((e) => { if (live) { setError(e.message); setBranchesFailed(true); } })
      .finally(() => { if (live) setBranchesLoading(false); });
    return () => {
      live = false;
    };
  }, [api, user, version]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    void Promise.all([api.bins(branch), api.dashboard(branch)])
      .then(([binData, metrics]) => {
        if (live) {
          setBins(binData);
          setDashboard(metrics);
          setLastRead(new Date().toLocaleTimeString());
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [api, branch, version]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    const timer = setTimeout(() => {
      void Promise.all([
        api.products(branch, search),
        api.stock(branch, search),
      ])
        .then(([p, s]) => {
          if (live) {
            setProducts(p);
            setStock(s);
          }
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, branch, search, version]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    const kind =
      tab === "receiving"
        ? "grns"
        : tab === "transfers"
          ? "transfers"
          : tab === "counts"
            ? "counts"
            : tab === "adjustments"
              ? "adjustments"
              : null;
    if (kind)
      void api
        .documents(kind, branch)
        .then((rows) => {
          if (live) setRecords(rows);
        })
        .catch((e) => setError(e.message));
    if (tab === "history")
      void api
        .movements(branch)
        .then((rows) => {
          if (live) setHistory(rows);
        })
        .catch((e) => setError(e.message));
    if (["overview", "expiry", "reports"].includes(tab))
      void api
        .report(
          branch,
          tab === "overview"
            ? "low-stock"
            : tab === "expiry"
              ? "expiry"
              : reportType,
          Number(days) || 30,
        )
        .then((rows) => {
          if (live) setReportRows(rows);
        })
        .catch((e) => setError(e.message));
    return () => {
      live = false;
    };
  }, [api, branch, tab, version, reportType, days]);
  useEffect(() => {
    setSelected(null);
    setStockDetail(null);
    setApprovalId("");
  }, [branch]);
  useEffect(() => {
    if (!selected) return;
    let live = true;
    void api
      .document(selected.kind, selected.doc.id)
      .then((doc) => {
        if (live)
          setSelected((current) =>
            current?.doc.id === doc.id ? { kind: current.kind, doc } : current,
          );
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [api, version, selected?.kind, selected?.doc.id]);
  const openDocument = async (
    kind: "grns" | "transfers" | "counts" | "adjustments",
    row: Row,
  ) => {
    await run(async () => {
      const doc = await api.document(kind, String(row.id));
      setSelected({ kind, doc });
      setApprovalId("");
    });
  };
  const close = () => {
    if (!busyRef.current) {
      setSelected(null);
      setStockDetail(null);
      setError("");
    }
  };
  const productOptions = options(products),
    binOptions = options(
      bins.filter((b) => !["reserved", "transit"].includes(b.kind)),
    ),
    salesBins = options(bins.filter((b) => b.kind === "sellable"));
  const field = (
    name: string,
    label: string,
    type: FormField["type"] = "text",
    extra: Partial<FormField> = {},
  ): FormField => ({ name, label, type, ...extra });
  const productField = field("productId", "Product", "select", {
      options: productOptions,
    }),
    reasonField = field("reason", "Reason / evidence", "textarea");
  const branchFields = [
    field("sourceBranch", "Source warehouse / branch", "select", {
      options: options(directory),
      value: directory.find((b) => b.isWarehouse)?.id ?? "",
    }),
    field("destinationBranch", "Destination branch", "select", {
      options: options(directory),
      value: branch,
    }),
  ];
  const form = (
    title: string,
    fields: FormField[],
    submit: string,
    onSubmit: (v: Record<string, string>, event: string) => Promise<void>,
  ) => (
    <OperationForm
      key={branch + title}
      title={title}
      fields={fields}
      submit={submit}
      onSubmit={onSubmit}
      run={run}
      busy={busy}
    />
  );
  const unit = (v: Record<string, string>) =>
    v.unit || products.find((p) => p.id === v.productId)?.unit || "";
  const sectionTitle: Record<Tab, string> = {
    overview: "Stock control dashboard",
    stock: "Availability & lot detail",
    receiving: "Warehouse receiving",
    transfers: "Transfers & distribution",
    counts: "Stocktakes & cycle counts",
    adjustments: "Adjustment approval",
    expiry: "Expiry & quarantine",
    history: "Movement history",
    reports: "Valuation & variance reports",
    setup: "Locations, units & reorder rules",
  };
  if (
    !user ||
    ![
      "inventory.read",
      "warehouse.read",
      "reports.read",
      "purchases.read",
    ].some((p) => user.permissions.includes(p))
  )
    return (
      <section role="alert">
        <h2 className="text-xl font-semibold">Inventory access not granted</h2>
        <p className="mt-2 text-sm text-slate-500">
          Your branch role does not authorize inventory or warehouse reporting.
        </p>
      </section>
    );
  return (
    <div className="space-y-5 text-slate-800">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mb-2 text-[10px] font-bold uppercase tracking-[.2em] text-emerald-700">
            Retailcore Enterprise / Supply chain
          </p>
          <h2 className="text-3xl font-semibold tracking-tight">
            Inventory operations
          </h2>
          <p className="mt-2 text-xs text-slate-500">
            Lot-level traceability. Approved movements. One stock ledger.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
            Branch / warehouse
            <select
              className={inputClass + " mt-1 min-w-56"}
              value={branch}
              disabled={busy || !!selected || !!stockDetail}
              onChange={(e) => setBranch(e.target.value)}
              aria-label="Inventory branch"
            >
              <option value="">Choose a site</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                  {b.isWarehouse ? " · Central warehouse" : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            className="min-h-11 rounded-lg border border-slate-300 px-3 text-xs"
            disabled={busy}
            onClick={() => setVersion((v) => v + 1)}
          >
            Refresh
          </button>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs">
        <span>
          <b className="text-emerald-800">
            {branches.find((b) => b.id === branch)?.pickingPolicy ?? "—"}{" "}
            picking
          </b>{" "}
          · Sales exclude reserved, held and expired lots
        </span>
        <span className="text-slate-400">
          {lastRead ? "Last server read " + lastRead : "Awaiting server data"} ·
          Online writes only
        </span>
        <a
          className="font-medium text-emerald-800 underline"
          href="/step-up"
          target="_blank"
          rel="noreferrer"
        >
          Verify privileged access ↗
        </a>
      </div>
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          {error} Previous results may be stale; refresh before acting.
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="flex justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs text-emerald-900"
        >
          {notice}
          <button
            aria-label="Dismiss inventory notification"
            onClick={() => setNotice("")}
          >
            ×
          </button>
        </div>
      )}
      <nav aria-label="Inventory modules" className="flex flex-wrap gap-2">
        {(Object.keys(sectionTitle) as Tab[]).map((t) => (
          <button
            key={t}
            className={
              "min-h-10 rounded-lg px-3 text-xs font-semibold " +
              (tab === t
                ? "bg-slate-900 text-white"
                : "border border-slate-200 bg-white text-slate-500")
            }
            onClick={() => {
              setTab(t);
              setError("");
            }}
          >
            {t === "overview"
              ? "Dashboard"
              : t === "history"
                ? "Movements"
                : t.charAt(0).toUpperCase() + t.slice(1)}
          </button>
        ))}
      </nav>
      {!branch ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-10 text-center text-slate-500">
          {branchesLoading ? "Loading authorized branches…" : branchesFailed ? "Unable to load branches. Please refresh to retry." : "No authorized active branches are configured."}
        </p>
      ) : (
        <section key={branch + tab} className="space-y-5">
          <div className="flex items-center justify-between">
            <h3 className="text-lg font-semibold">{sectionTitle[tab]}</h3>
            {["overview", "stock", "receiving", "transfers"].includes(tab) && (
              <input
                className={inputClass + " max-w-xs"}
                placeholder="Find product by name / SKU…"
                aria-label="Inventory product search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            )}
          </div>
          {tab === "overview" && (
            <>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {[
                  ["Available base units", dashboard?.available],
                  ["Reserved / picked", dashboard?.reserved],
                  ["Goods in transit", dashboard?.inTransit],
                  ["Quarantine / damage", dashboard?.held],
                  ["Known stock value · LKR", dashboard?.knownValue],
                  [
                    "Quantity with unknown cost",
                    dashboard?.unknownCostQuantity,
                  ],
                  ["Expired lots", dashboard?.expiredLots],
                  ["Low-stock rules triggered", dashboard?.lowStock],
                ].map(([label, value]) => (
                  <div
                    className="rounded-xl border border-slate-200 bg-white p-5"
                    key={label}
                  >
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                      {label}
                    </p>
                    <strong className="mt-3 block text-2xl font-semibold tracking-tight text-slate-900">
                      {value ?? "—"}
                    </strong>
                  </div>
                ))}
              </div>
              <p className="text-xs text-slate-500">
                Known value excludes unvalued legacy/found lots. Quantities
                across mixed product units are operational totals, not a common
                physical unit.
              </p>
              <div className="flex items-center justify-between">
                <h4 className="font-semibold">Low-stock alerts</h4>
                <CsvButton rows={reportRows} name="low-stock" />
              </div>
              <DataTable
                rows={reportRows}
                columns={columns(
                  "sku",
                  "name",
                  "unit",
                  "available",
                  "minimum",
                  "target",
                  "suggested",
                  "sourceName",
                )}
                onSelect={
                  can("warehouse.transfers.create")
                    ? (row) =>
                        void run(async () => {
                          await mutate("replenishments", {
                            branchId: branch,
                            productId: row.productId,
                            sourceEvent: crypto.randomUUID(),
                          });
                        })
                    : undefined
                }
                empty="No reorder thresholds are triggered. Configure explicit rules in Setup."
              />
            </>
          )}
          {tab === "stock" && (
            <>
              <DataTable
                rows={stock.items}
                columns={columns(
                  "sku",
                  "name",
                  "binCode",
                  "kind",
                  "lotCode",
                  "expiresOn",
                  "quantity",
                  "available",
                  "unitCost",
                  "value",
                )}
                onSelect={(row) =>
                  void run(async () => {
                    const item = stock.items.find((i) => i.id === row.id);
                    if (item) {
                      setStockDetail(item);
                      setDetailHistory(
                        (await api.movements(branch, item.productId)).items,
                      );
                    }
                  })
                }
              />
              {stock.next && (
                <ActionButton
                  secondary
                  busy={busy}
                  run={run}
                  action={async () => {
                    const data = await api.stock(
                      branch,
                      search,
                      stock.next ?? undefined,
                    );
                    setStock((s) => ({
                      items: [...s.items, ...data.items],
                      next: data.next,
                    }));
                  }}
                >
                  Load more stock positions
                </ActionButton>
              )}
            </>
          )}
          {tab === "receiving" && (
            <>
              <DataTable
                rows={records}
                columns={columns(
                  "id",
                  "supplier_reference",
                  "state",
                  "created_at",
                  "approved_by",
                )}
                onSelect={(row) => void openDocument("grns", row)}
              />
              {can("purchases.manage") &&
                form(
                  "Create GRN for independent approval",
                  [
                    field(
                      "supplierReference",
                      "Supplier / source GRN reference",
                    ),
                    productField,
                    field("quantity", "Quantity in entered unit", "number"),
                    field(
                      "unit",
                      "Unit code (blank = product base unit)",
                      "text",
                      { required: false },
                    ),
                    field("unitCost", "Cost per base unit · LKR", "number", {
                      hint: "Explicit acquisition cost; no sales-price valuation.",
                    }),
                  ],
                  "Create draft GRN",
                  async (v, event) => {
                    await mutate("grns", {
                      branchId: branch,
                      supplierReference: v.supplierReference,
                      lines: [
                        {
                          productId: v.productId,
                          quantity: v.quantity,
                          unit: unit(v),
                          unitCost: v.unitCost,
                        },
                      ],
                      sourceEvent: event,
                    });
                  },
                )}
              <p className="text-xs text-slate-500">
                Only independently approved GRNs can receive. This form creates
                one line; the API supports up to 200 lines. Costs and approved
                quantities remain frozen.
              </p>
            </>
          )}
          {tab === "transfers" && (
            <>
              <DataTable
                rows={records}
                columns={columns(
                  "id",
                  "source_name",
                  "destination_name",
                  "state",
                  "reason",
                  "created_at",
                )}
                onSelect={(row) => void openDocument("transfers", row)}
              />
              {can("warehouse.transfers.create") &&
                form(
                  "Request stock distribution",
                  [
                    ...branchFields,
                    productField,
                    field("quantity", "Requested quantity", "number"),
                    field("unit", "Unit code (blank = base)", "text", {
                      required: false,
                    }),
                    reasonField,
                  ],
                  "Request transfer",
                  async (v, event) => {
                    await mutate("transfers", {
                      sourceBranch: v.sourceBranch,
                      destinationBranch: v.destinationBranch,
                      reason: v.reason,
                      lines: [
                        {
                          productId: v.productId,
                          quantity: v.quantity,
                          unit: unit(v),
                        },
                      ],
                      sourceEvent: event,
                    });
                  },
                )}
              <ActionButton
                secondary
                busy={busy}
                run={run}
                action={async () =>
                  setReplenishments(
                    await api.documents("replenishments", branch),
                  )
                }
              >
                Refresh replenishment requests
              </ActionButton>
              <DataTable
                rows={replenishments}
                columns={columns(
                  "id",
                  "state",
                  "product_id",
                  "quantity",
                  "source_branch",
                  "transfer_id",
                )}
              />
              {can("warehouse.transfers.create") &&
                replenishments
                  .filter((r) => r.state === "requested")
                  .map((row) => (
                    <div
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4"
                      key={String(row.id)}
                    >
                      <span className="text-xs">
                        Request {String(row.id)} · {String(row.quantity)} base
                        units
                      </span>
                      <ActionButton
                        busy={busy}
                        run={run}
                        action={async (event) => {
                          const result = await mutate("transfers", {
                            sourceEvent: event,
                            sourceBranch: row.source_branch,
                            destinationBranch: row.branch_id,
                            replenishmentId: row.id,
                            reason:
                              "Approved replenishment request " +
                              String(row.id),
                            lines: [
                              {
                                productId: row.product_id,
                                quantity: String(row.quantity),
                                unit: String(row.unit),
                              },
                            ],
                          });
                          setReplenishments(
                            await api.documents("replenishments", branch),
                          );
                          setNotice(
                            "Linked transfer " +
                              result.id +
                              " awaits independent source approval.",
                          );
                        }}
                      >
                        Convert to linked transfer
                      </ActionButton>
                    </div>
                  ))}
            </>
          )}
          {tab === "counts" && (
            <>
              <DataTable
                rows={records}
                columns={columns("id", "kind", "state", "reason", "created_at")}
                onSelect={(row) => void openDocument("counts", row)}
              />
              {can("warehouse.transfers.create") &&
                form(
                  "Start a physical or cycle count",
                  [
                    field("binId", "Count location", "select", {
                      options: binOptions,
                    }),
                    field("kind", "Count type", "select", {
                      options: [
                        { value: "physical", label: "Physical stocktake" },
                        { value: "cycle", label: "Cycle count" },
                      ],
                      value: "cycle",
                    }),
                    field("productId", "Optional product scope", "select", {
                      options: productOptions,
                      required: false,
                    }),
                    reasonField,
                  ],
                  "Capture quantity / revision snapshot",
                  async (v, event) => {
                    await mutate("counts", {
                      branchId: branch,
                      binId: v.binId,
                      kind: v.kind,
                      productIds: v.productId ? [v.productId] : [],
                      reason: v.reason,
                      sourceEvent: event,
                    });
                  },
                )}
              <p className="text-xs text-slate-500">
                Counts are bounded to 1,000 positions per document. If stock
                moves after the snapshot, posting is rejected and the original
                evidence is retained.
              </p>
            </>
          )}
          {tab === "adjustments" && (
            <>
              <DataTable
                rows={records}
                columns={columns("id", "kind", "state", "reason", "created_at")}
                onSelect={(row) => void openDocument("adjustments", row)}
              />
              <p className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
                Open a stock position to request an adjustment, write-off or
                inspected release. All such changes require a different
                authorized approver, including unvalued stock and zero-threshold
                policies.
              </p>
              {can("inventory.adjust") &&
                form(
                  "Record found stock for approval",
                  [
                    productField,
                    field("quantity", "Found base quantity", "number"),
                    field("lotCode", "Observed batch / lot code"),
                    field("expiresOn", "Expiry date", "date", {
                      required: false,
                    }),
                    field(
                      "unitCost",
                      "Verified cost per base unit (blank = unknown)",
                      "number",
                      { required: false },
                    ),
                    reasonField,
                  ],
                  "Create quarantined found-stock request",
                  async (v, event) => {
                    await mutate("found", {
                      branchId: branch,
                      productId: v.productId,
                      quantity: v.quantity,
                      lotCode: v.lotCode,
                      expiresOn: v.expiresOn || null,
                      unitCost: v.unitCost || null,
                      reason: v.reason,
                      sourceEvent: event,
                    });
                  },
                )}
            </>
          )}
          {tab === "expiry" && (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <label className="text-xs">
                  Expiry horizon · days
                  <input
                    aria-label="Expiry horizon days"
                    className={inputClass + " ml-2 inline-block w-24"}
                    type="number"
                    min="0"
                    max="365"
                    value={days}
                    onChange={(e) => setDays(e.target.value)}
                  />
                </label>
                {can("warehouse.transfers.create") && (
                  <ActionButton
                    busy={busy}
                    run={run}
                    action={async (event) => {
                      await mutate("expiry", {
                        branchId: branch,
                        sourceEvent: event,
                      });
                    }}
                  >
                    Quarantine expired stock
                  </ActionButton>
                )}
                <CsvButton rows={reportRows} name="expiry-alerts" />
              </div>
              <DataTable
                rows={reportRows}
                columns={columns(
                  "sku",
                  "name",
                  "binCode",
                  "kind",
                  "lotCode",
                  "expiresOn",
                  "quantity",
                  "available",
                  "expired",
                )}
              />
              <p className="text-xs text-slate-500">
                Expired lots are blocked from sale immediately by date
                eligibility, even before quarantine processing. Quarantine
                preserves value; disposal requires approved write-off.
              </p>
            </>
          )}
          {tab === "history" && (
            <>
              <DataTable
                rows={history.items}
                columns={columns(
                  "occurredAt",
                  "sku",
                  "binCode",
                  "lotCode",
                  "kind",
                  "quantity",
                  "unitCost",
                  "reason",
                  "sourceEvent",
                )}
              />
              {history.next && (
                <ActionButton
                  secondary
                  busy={busy}
                  run={run}
                  action={async () => {
                    const page = await api.movements(
                      branch,
                      undefined,
                      history.next ?? undefined,
                    );
                    setHistory((h) => ({
                      items: [...h.items, ...page.items],
                      next: page.next,
                    }));
                  }}
                >
                  Load earlier movements
                </ActionButton>
              )}
            </>
          )}
          {tab === "reports" && (
            <>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  className={inputClass + " max-w-xs"}
                  aria-label="Inventory report type"
                  value={reportType}
                  onChange={(e) =>
                    setReportType(e.target.value as InventoryReport)
                  }
                >
                  {(
                    [
                      "valuation",
                      "variance",
                      "shrinkage",
                      "tieout",
                      "low-stock",
                      "expiry",
                    ] as InventoryReport[]
                  ).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
                <label className="text-xs">
                  Period / horizon days
                  <input
                    className={inputClass + " ml-2 inline-block w-24"}
                    type="number"
                    min="0"
                    max="365"
                    value={days}
                    onChange={(e) => setDays(e.target.value)}
                  />
                </label>
                <CsvButton rows={reportRows} name={"inventory-" + reportType} />
              </div>
              <DataTable
                rows={reportRows}
                columns={(reportRows[0]
                  ? Object.keys(reportRows[0]).filter(
                      (k) => !["productId", "countId"].includes(k),
                    )
                  : ["sku", "quantity", "knownValue"]
                ).map((key) => ({
                  key,
                  label: key.replace(/([A-Z])/g, " $1"),
                }))}
                empty={
                  reportType === "tieout"
                    ? "No ledger/projection differences found."
                    : "No records for the selected report scope."
                }
              />
              <p className="text-xs text-slate-500">
                Reports are server-generated, bounded to 1,000 displayed rows.
                Valuation uses receipt cost layers and separately identifies
                unknown costs; it is not sales-price or market valuation.
              </p>
            </>
          )}
          {tab === "setup" && (
            <div className="grid gap-5 lg:grid-cols-2">
              {can("settings.manage") && (
                <>
                  {form(
                    "Site and picking policy",
                    [
                      field("isWarehouse", "Site type", "select", {
                        options: [
                          { value: "true", label: "Central warehouse" },
                          { value: "false", label: "Retail branch" },
                        ],
                        value: "false",
                      }),
                      field("pickingPolicy", "Picking policy", "select", {
                        options: [
                          { value: "FEFO", label: "FEFO · earliest expiry" },
                          {
                            value: "FIFO",
                            label: "FIFO · first received at site",
                          },
                        ],
                        value: "FEFO",
                      }),
                    ],
                    "Save site policy",
                    async (v, event) => {
                      await mutate("sites", {
                        branchId: branch,
                        isWarehouse: v.isWarehouse === "true",
                        pickingPolicy: v.pickingPolicy,
                        sourceEvent: event,
                      });
                    },
                  )}
                  {form(
                    "Add warehouse / branch bin",
                    [
                      field("code", "Bin code"),
                      field("name", "Location name"),
                      field("kind", "Stock classification", "select", {
                        options: [
                          { value: "sellable", label: "Sellable" },
                          { value: "quarantine", label: "Quarantine" },
                          { value: "damaged", label: "Damaged" },
                        ],
                      }),
                    ],
                    "Create bin",
                    async (v, event) => {
                      await mutate("bins", {
                        branchId: branch,
                        code: v.code,
                        name: v.name,
                        kind: v.kind,
                        sourceEvent: event,
                      });
                    },
                  )}
                  {form(
                    "Product conversion and expiry policy",
                    [
                      productField,
                      field("code", "Unit code (e.g. a verified case unit)"),
                      field("factor", "Base units per entered unit", "text", {
                        hint: "Up to six decimals. Base quantities must remain exact.",
                      }),
                      field(
                        "expiryRequired",
                        "Expiry required for sellable receipts",
                        "select",
                        {
                          options: [
                            { value: "true", label: "Required" },
                            { value: "false", label: "Not required" },
                          ],
                          value: "false",
                        },
                      ),
                    ],
                    "Save catalog unit policy",
                    async (v, event) => {
                      await mutate("units", {
                        branchId: branch,
                        productId: v.productId,
                        code: v.code,
                        factor: v.factor,
                        expiryRequired: v.expiryRequired === "true",
                        sourceEvent: event,
                      });
                    },
                  )}
                </>
              )}
              {can("inventory.adjust") &&
                form(
                  "Reorder threshold and supply source",
                  [
                    productField,
                    field("minimum", "Minimum available base units", "number"),
                    field("target", "Target available base units", "number"),
                    field(
                      "sourceBranch",
                      "Supply warehouse / branch",
                      "select",
                      {
                        options: options(
                          directory.filter((b) => b.id !== branch),
                        ),
                      },
                    ),
                  ],
                  "Save reorder rule",
                  async (v, event) => {
                    await mutate("reorder", {
                      branchId: branch,
                      productId: v.productId,
                      minimum: v.minimum,
                      target: v.target,
                      sourceBranch: v.sourceBranch,
                      sourceEvent: event,
                    });
                  },
                )}
            </div>
          )}
        </section>
      )}
      {stockDetail && (
        <InventoryModal
          title={stockDetail.sku + " · " + stockDetail.lotCode}
          busy={busy}
          onClose={close}
        >
          <div className="mb-5 grid gap-3 sm:grid-cols-3">
            {[
              ["Location", stockDetail.binCode],
              [
                "On hand / available",
                stockDetail.quantity + " / " + stockDetail.available,
              ],
              ["Expiry", stockDetail.expiresOn ?? "Unknown / not applicable"],
              ["Cost per base unit", stockDetail.unitCost ?? "Unknown"],
              ["Provenance", stockDetail.provenance],
              ["Revision", stockDetail.revision],
            ].map(([k, v]) => (
              <div
                key={k}
                className="rounded-lg border border-slate-200 bg-white p-3 text-xs"
              >
                <small className="block text-slate-400">{k}</small>
                <b>{v}</b>
              </div>
            ))}
          </div>
          {can("warehouse.transfers.create") &&
            form(
              "Hold damaged or suspect stock",
              [
                field("quantity", "Actual affected base quantity", "number"),
                field("kind", "Disposition", "select", {
                  options: [
                    { value: "damage", label: "Damaged stock" },
                    { value: "quarantine", label: "Quarantine for inspection" },
                  ],
                }),
                reasonField,
              ],
              "Move to controlled hold",
              async (v, event) => {
                await mutate("damage", {
                  branchId: branch,
                  positionId: stockDetail.id,
                  quantity: v.quantity,
                  kind: v.kind,
                  reason: v.reason,
                  sourceEvent: event,
                });
              },
            )}
          {can("inventory.adjust") &&
            form(
              "Request approved stock adjustment",
              [
                field("kind", "Adjustment type", "select", {
                  options: [
                    { value: "adjustment", label: "Signed adjustment" },
                    { value: "writeoff", label: "Write-off (negative delta)" },
                    { value: "release", label: "Release inspected held stock" },
                  ],
                }),
                field(
                  "quantity",
                  "Signed base delta / release quantity",
                  "text",
                  {
                    hint: "Write-offs use a negative value; releases use a positive value.",
                  },
                ),
                field(
                  "destinationBinId",
                  "Release destination (only for release)",
                  "select",
                  { options: salesBins, required: false },
                ),
                reasonField,
              ],
              "Create adjustment evidence",
              async (v, event) => {
                await mutate("adjustments", {
                  branchId: branch,
                  kind: v.kind,
                  reason: v.reason,
                  items: [
                    {
                      positionId: stockDetail.id,
                      quantity: v.quantity,
                      ...(v.destinationBinId
                        ? { destinationBinId: v.destinationBinId }
                        : {}),
                    },
                  ],
                  sourceEvent: event,
                });
              },
            )}
          <h3 className="my-4 font-semibold">Product movement history</h3>
          <DataTable
            rows={detailHistory}
            columns={columns(
              "occurredAt",
              "binCode",
              "lotCode",
              "kind",
              "quantity",
              "reason",
            )}
          />
        </InventoryModal>
      )}
      {selected && (
        <InventoryModal
          title={selected.kind + " · " + selected.doc.id.slice(0, 8)}
          busy={busy}
          onClose={close}
        >
          <DocumentActions
            selected={selected}
            branch={branch}
            bins={bins}
            userId={user.userId}
            api={api}
            busy={busy}
            run={run}
            mutate={mutate}
            can={can}
            form={form}
            approvalId={approvalId}
            setApprovalId={setApprovalId}
          />
        </InventoryModal>
      )}
    </div>
  );
}
type DocumentProps = {
  selected: {
    kind: "grns" | "transfers" | "counts" | "adjustments";
    doc: InventoryDocument;
  };
  branch: string;
  bins: { id: string; kind: string; code: string; name: string }[];
  userId: string;
  api: InventoryApi;
  busy: boolean;
  run: Run;
  mutate: (
    action: InventoryAction,
    input: unknown,
    id?: string,
  ) => Promise<{ id: string; state?: string | undefined }>;
  can: (permission: string, branch?: string) => boolean;
  form: (
    title: string,
    fields: FormField[],
    submit: string,
    onSubmit: (values: Record<string, string>, event: string) => Promise<void>,
  ) => ReactNode;
  approvalId: string;
  setApprovalId: (id: string) => void;
};
function DocumentActions({
  selected,
  bins,
  userId,
  busy,
  run,
  mutate,
  can,
  form,
  approvalId,
  setApprovalId,
}: DocumentProps) {
  const { kind, doc } = selected;
  const branch = doc.branchId ?? doc.sourceBranch ?? "";
  const [amounts, setAmounts] = useState<Record<string, string>>({}),
    [held, setHeld] = useState<Record<string, string>>({}),
    [destination, setDestination] = useState(
      bins.find((b) => b.kind === "sellable")?.id ?? "",
    ),
    [note, setNote] = useState("");
  const rows = doc.lines;
  const owner = (doc.createdBy ?? doc.requestedBy) === userId;
  const post = (
    action: InventoryAction,
    event: string,
    body: Record<string, unknown> = {},
  ) =>
    mutate(action, { sourceEvent: event, ...body }, doc.id).then(
      () => undefined,
    );
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-3 rounded-lg border border-slate-200 bg-white p-4 text-xs">
        <b>Status: {doc.state}</b>
        <span>{doc.supplierReference ?? doc.reason}</span>
        <span className="text-slate-400">Document {doc.id}</span>
      </div>
      <DataTable
        rows={rows}
        columns={
          kind === "grns"
            ? columns("sku", "name", "quantity", "received", "unit", "unitCost")
            : kind === "transfers"
              ? columns("sku", "name", "quantity", "picked", "unit")
              : kind === "counts"
                ? columns(
                    "sku",
                    "lotCode",
                    "binCode",
                    "expected",
                    "counted",
                    "stale",
                  )
                : columns(
                    "productId",
                    "lotId",
                    "quantity",
                    "expectedQuantity",
                    "unitCost",
                  )
        }
      />
      {kind === "grns" && (
        <>
          <div className="flex flex-wrap gap-3">
            {doc.state === "draft" && can("purchases.approve", branch) && (
              <ActionButton
                busy={busy}
                run={run}
                disabled={owner}
                action={(event) => post("grn-approve", event)}
              >
                Approve GRN · different approver
              </ActionButton>
            )}
            {owner && doc.state === "draft" && (
              <p className="text-xs text-amber-700">
                Another authorized procurement approver must approve this GRN.
              </p>
            )}
          </div>
          {["approved", "receiving"].includes(doc.state) &&
            can("warehouse.transfers.create", branch) &&
            form(
              "Record actual goods received",
              [
                {
                  name: "lineId",
                  label: "Approved GRN line",
                  type: "select",
                  options: rows.map((r) => ({
                    value: String(r.id),
                    label:
                      String(r.sku) +
                      " · approved " +
                      String(r.quantity) +
                      " / received " +
                      String(r.received),
                  })),
                },
                {
                  name: "quantity",
                  label: "Actual received base quantity",
                  type: "number",
                },
                { name: "lotCode", label: "Supplier / observed lot code" },
                {
                  name: "expiresOn",
                  label: "Expiry date",
                  type: "date",
                  required: false,
                },
                {
                  name: "binId",
                  label: "Receiving bin",
                  type: "select",
                  options: options(
                    bins.filter(
                      (b) => !["reserved", "transit"].includes(b.kind),
                    ),
                  ),
                },
              ],
              "Post approved receipt",
              async (v, event) => {
                await post("grn-receive", event, {
                  items: [
                    {
                      lineId: v.lineId,
                      quantity: v.quantity,
                      lotCode: v.lotCode,
                      expiresOn: v.expiresOn || null,
                      binId: v.binId,
                    },
                  ],
                });
              },
            )}
          <p className="text-xs text-slate-500">
            Receive only physically verified quantities. Expired or undated
            perishable goods require a quarantine bin.
          </p>
        </>
      )}
      {kind === "transfers" && (
        <>
          <div className="flex flex-wrap gap-3">
            {doc.state === "requested" && owner &&
              can("warehouse.transfers.create", doc.sourceBranch) && (
                <ActionButton
                  secondary
                  busy={busy}
                  run={run}
                  action={async (event) => {
                    if (!window.confirm("Cancel this unapproved transfer request? No stock has been moved.")) return;
                    await post("transfer-cancel", event);
                  }}
                >
                  Cancel transfer request
                </ActionButton>
              )}
            {doc.state === "requested" &&
              can("warehouse.transfers.approve", doc.sourceBranch) && (
                <ActionButton
                  busy={busy}
                  run={run}
                  disabled={owner}
                  action={(event) => post("transfer-approve", event)}
                >
                  Approve source dispatch
                </ActionButton>
              )}
            {doc.state === "picked" &&
              can("warehouse.transfers.create", doc.sourceBranch) && (
                <ActionButton
                  busy={busy}
                  run={run}
                  action={(event) => post("transfer-dispatch", event)}
                >
                  Dispatch picked stock into transit
                </ActionButton>
              )}
          </div>
          {doc.state === "approved" &&
            can("warehouse.transfers.create", doc.sourceBranch) && (
              <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
                <h3 className="font-semibold">
                  Pick base quantities · FIFO/FEFO allocation
                </h3>
                {rows.map((row) => (
                  <label
                    key={String(row.id)}
                    className="flex items-center gap-3 text-xs"
                  >
                    <span className="flex-1">
                      {String(row.sku)} · requested {String(row.quantity)}
                    </span>
                    <input
                      className={inputClass + " max-w-36"}
                      aria-label={"Pick " + String(row.sku)}
                      value={amounts[String(row.id)] ?? ""}
                      inputMode="decimal"
                      placeholder="Actual picked"
                      onChange={(e) =>
                        setAmounts((a) => ({
                          ...a,
                          [String(row.id)]: e.target.value,
                        }))
                      }
                    />
                  </label>
                ))}
                <label className="block text-xs">
                  Short-pick note
                  <input
                    className={inputClass + " mt-1"}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
                <ActionButton
                  busy={busy}
                  run={run}
                  action={(event) =>
                    post("transfer-pick", event, {
                      items: rows
                        .filter((r) => Number(amounts[String(r.id)] ?? "0") > 0)
                        .map((r) => ({
                          lineId: r.id,
                          quantity: amounts[String(r.id)],
                        })),
                      note,
                    })
                  }
                >
                  Reserve the actual picked quantities
                </ActionButton>
              </div>
            )}
          {doc.allocations && !!doc.allocations.length && (
            <DataTable
              rows={doc.allocations}
              columns={columns(
                "id",
                "sku",
                "lotCode",
                "expiresOn",
                "quantity",
                "good",
                "held",
                "lost",
              )}
            />
          )}{" "}
          {["in_transit", "discrepancy"].includes(doc.state) &&
            can("warehouse.transfers.create", doc.destinationBranch) && (
              <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
                <h3 className="font-semibold">
                  Destination receipt and discrepancy record
                </h3>
                <label className="block text-xs">
                  Sellable destination
                  <select
                    className={inputClass + " mt-1"}
                    value={destination}
                    onChange={(e) => setDestination(e.target.value)}
                  >
                    {bins
                      .filter((b) => b.kind === "sellable")
                      .map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.code} · {b.name}
                        </option>
                      ))}
                  </select>
                </label>
                {doc.allocations?.map((a) => (
                  <div
                    key={String(a.id)}
                    className="grid grid-cols-3 items-center gap-2 text-xs"
                  >
                    <span>
                      {String(a.sku)} · {String(a.lotCode)}
                    </span>
                    <input
                      aria-label={"Good quantity " + String(a.id)}
                      className={inputClass}
                      value={amounts[String(a.id)] ?? ""}
                      onChange={(e) =>
                        setAmounts((v) => ({
                          ...v,
                          [String(a.id)]: e.target.value,
                        }))
                      }
                      placeholder="Good qty"
                      inputMode="decimal"
                    />
                    <input
                      aria-label={"Quarantine quantity " + String(a.id)}
                      className={inputClass}
                      value={held[String(a.id)] ?? ""}
                      onChange={(e) =>
                        setHeld((v) => ({
                          ...v,
                          [String(a.id)]: e.target.value,
                        }))
                      }
                      placeholder="Hold qty"
                      inputMode="decimal"
                    />
                  </div>
                ))}
                <label className="block text-xs">
                  Receipt evidence / discrepancy note
                  <input
                    className={inputClass + " mt-1"}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </label>
                <ActionButton
                  busy={busy}
                  run={run}
                  action={(event) =>
                    post("transfer-receive", event, {
                      binId: destination,
                      items: doc.allocations
                        ?.filter(
                          (a) =>
                            Number(amounts[String(a.id)] ?? "0") +
                              Number(held[String(a.id)] ?? "0") >
                            0,
                        )
                        .map((a) => ({
                          allocationId: a.id,
                          good: amounts[String(a.id)] || "0",
                          hold: held[String(a.id)] || "0",
                        })),
                      note,
                    })
                  }
                >
                  Record receipt; retain any shortage in transit
                </ActionButton>
              </div>
            )}
          {doc.state === "discrepancy" &&
            can("inventory.adjust", doc.sourceBranch) &&
            form(
              "Request outstanding transit loss write-off",
              [
                {
                  name: "reason",
                  label: "Loss investigation / evidence",
                  type: "textarea",
                },
              ],
              "Create approved-loss adjustment request",
              async (v, event) => {
                await post("transfer-loss", event, { reason: v.reason });
              },
            )}
        </>
      )}
      {kind === "counts" && doc.state === "draft" && owner && (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
          <h3 className="font-semibold">Record actual counted quantities</h3>
          {rows.map((row) => (
            <label
              className="flex items-center gap-3 text-xs"
              key={String(row.id)}
            >
              <span className="flex-1">
                {String(row.sku)} · lot {String(row.lotCode)}
              </span>
              <input
                className={inputClass + " max-w-40"}
                aria-label={"Count " + String(row.id)}
                placeholder="Actual count"
                value={amounts[String(row.id)] ?? String(row.counted ?? "")}
                onChange={(e) =>
                  setAmounts((a) => ({
                    ...a,
                    [String(row.id)]: e.target.value,
                  }))
                }
                inputMode="decimal"
              />
            </label>
          ))}
          <div className="flex flex-wrap gap-3">
            <ActionButton
              busy={busy}
              run={run}
              action={(event) =>
                post("count-capture", event, {
                  items: rows
                    .filter(
                      (r) => (amounts[String(r.id)] ?? r.counted ?? "") !== "",
                    )
                    .map((r) => ({
                      lineId: r.id,
                      quantity: amounts[String(r.id)] ?? String(r.counted),
                    })),
                })
              }
            >
              Save actual counts
            </ActionButton>
            <ActionButton
              secondary
              busy={busy}
              run={run}
              action={(event) => post("count-submit", event)}
            >
              Submit captured count for approval
            </ActionButton>
          </div>
        </div>
      )}
      {["counts", "adjustments"].includes(kind) &&
        doc.state === "submitted" &&
        owner && (
          <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4">
            <p className="text-sm font-semibold text-amber-900">
              Independent inventory approval is mandatory.
            </p>
            <p className="text-xs text-amber-800">
              The reviewer sees the exact lot quantities, snapshot revisions and
              known/unknown valuation. Any intervening stock movement
              invalidates posting.
            </p>
            <div className="flex flex-wrap gap-3">
              <ActionButton
                busy={busy}
                run={run}
                action={(event) =>
                  post(
                    kind === "counts"
                      ? "count-approval"
                      : "adjustment-approval",
                    event,
                  )
                }
              >
                Request inventory approval
              </ActionButton>
              <a
                className="inline-flex min-h-11 items-center rounded-lg border border-amber-300 bg-white px-3 text-xs font-semibold"
                href="/approvals"
                target="_blank"
                rel="noreferrer"
              >
                Open supervisor approvals ↗
              </a>
            </div>
            <label className="block text-xs">
              Approval ID
              <input
                className={inputClass + " mt-1"}
                value={approvalId}
                onChange={(e) => setApprovalId(e.target.value)}
              />
            </label>
            <ActionButton
              busy={busy}
              run={run}
              disabled={!approvalId}
              action={(event) =>
                post(
                  kind === "counts" ? "count-post" : "adjustment-post",
                  event,
                  { approvalId },
                )
              }
            >
              Post reviewed inventory movements
            </ActionButton>
          </div>
        )}
      {kind === "counts" &&
        owner &&
        ["draft", "submitted"].includes(doc.state) && (
          <ActionButton
            secondary
            busy={busy}
            run={run}
            action={(event) => post("count-cancel", event)}
          >
            Cancel count; preserve its evidence
          </ActionButton>
        )}
    </div>
  );
}
