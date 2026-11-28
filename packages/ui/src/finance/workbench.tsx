import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FinanceApi,
  accountRoles,
  type FinanceCommand,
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
} from "../inventory/widgets.js";
import {
  JournalComposer,
  CampaignComposer,
  LoyaltyComposer,
} from "./composers.js";
type Row = Record<string, unknown>;
const cols = (...keys: string[]) =>
    keys.map((key) => ({ key, label: key.replaceAll("_", " ") })),
  field = (
    name: string,
    label: string,
    extra: Partial<FormField> = {},
  ): FormField => ({ name, label, ...extra });
export function FinanceWorkbench() {
  const { api: identity, user } = useIdentity(),
    api = useMemo(() => new FinanceApi(identity), [identity]);
  const [branches, setBranches] = useState<
      Awaited<ReturnType<FinanceApi["branches"]>>
    >([]),
    [branch, setBranch] = useState(""),
    [tab, setTab] = useState("journals"),
    [q, setQuery] = useState(""),
    [page, setPage] = useState(1),
    [rows, setRows] = useState<Row[]>([]),
    [total, setTotal] = useState(0),
    [accounts, setAccounts] = useState<Row[]>([]),
    [products, setProducts] = useState<
      Awaited<ReturnType<FinanceApi["products"]>>
    >([]),
    [version, setVersion] = useState(0),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [selected, setSelected] = useState<Row | null>(null),
    [member, setMember] = useState<Row | null>(null),
    [customerId, setCustomerId] = useState(""),
    [from, setFrom] = useState(""),
    [to, setTo] = useState(""),
    [report, setReport] = useState("trial-balance");
  const lock = useRef(false),
    can = (permission: string) =>
      !!user &&
      (user.globalPermissions.includes(permission) ||
        (user.branchId === branch && user.permissions.includes(permission))),
    reload = () => setVersion((v) => v + 1);
  const run: Run = useCallback(async (work) => {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (!navigator.onLine)
        throw Error("Financial and loyalty changes require a connection.");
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
  useEffect(() => {
    let live = true;
    void api
      .branches()
      .then((data) => {
        if (live) {
          setBranches(data);
          setBranch((b) =>
            data.some((r) => r.id === b) ? b : (data[0]?.id ?? ""),
          );
        }
      })
      .catch((e) => setError(e.message));
    return () => {
      live = false;
    };
  }, [api]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    setRows([]);
    const timer = setTimeout(() => {
      if (tab === "reports") {
        if (!from || !to) return;
        void api
          .report(report, { branchId: branch, from, to })
          .then((data) => {
            if (live) {
              setRows(data);
              setTotal(data.length);
            }
          })
          .catch((e) => {
            if (live) setError(e.message);
          });
      } else
        void api
          .list(tab, { branchId: branch, q, page, limit: 25 })
          .then((data) => {
            if (live) {
              setRows(data.items);
              setTotal(data.total);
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
  }, [api, branch, tab, q, page, version, from, to, report]);
  useEffect(() => {
    if (!branch) return;
    let live = true;
    void api
      .products(branch, q)
      .then((data) => {
        if (live) setProducts(data);
      })
      .catch(() => {});
    if (can("finance.read"))
      void api
        .list("accounts", { branchId: branch, limit: 100 })
        .then((data) => {
          if (live) setAccounts(data.items);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    return () => {
      live = false;
    };
  }, [api, branch, version, q, user]);
  useEffect(() => setPage(1), [branch, tab, q]);
  const mutate = async (
    action: FinanceCommand,
    input: unknown,
    id?: string,
  ) => {
    const result = await api.command(action, input, id);
    setNotice(
      "Recorded " +
        action +
        " · " +
        result.id +
        (result.state ? " · " + result.state : ""),
    );
    reload();
    if (selected && tab === "journals")
      setSelected(await api.journal(String(selected.id)));
    return result;
  };
  const form = (
    title: string,
    fields: FormField[],
    submit: string,
    onSubmit: (v: Record<string, string>, event: string) => Promise<void>,
  ) => (
    <OperationForm
      key={title + branch}
      title={title}
      fields={fields}
      submit={submit}
      onSubmit={onSubmit}
      busy={busy}
      run={run}
    />
  );
  const nav = [
    ...(can("finance.read")
      ? [
          "journals",
          "accounts",
          "periods",
          "period-actions",
          "mappings",
          "credit-limits",
          "reports",
        ]
      : []),
    ...(can("settings.read") || can("settings.manage") ? ["taxes"] : []),
    ...(can("promotions.manage") ? ["campaigns"] : []),
    ...(can("loyalty.manage") ? ["loyalty-policies", "members"] : []),
  ];
  useEffect(() => {
    if (nav.length && !nav.includes(tab)) setTab(nav[0]!);
  }, [nav.join(","), tab]);
  if (!user || !nav.length)
    return (
      <p role="alert">
        Financial or commerce administration access is not granted.
      </p>
    );
  const tableColumns =
    tab === "journals"
      ? cols(
          "id",
          "accounting_date",
          "source_kind",
          "source_ref",
          "description",
          "state",
        )
      : tab === "accounts"
        ? cols("id", "code", "name", "category", "control", "active")
        : tab === "periods"
          ? cols("id", "name", "starts_on", "ends_on", "state")
          : tab === "period-actions"
            ? cols("id", "period_id", "kind", "state", "reason")
            : tab === "taxes"
              ? cols(
                  "code",
                  "version",
                  "product_id",
                  "rate_bps",
                  "inclusive",
                  "starts_at",
                  "legal_reference",
                )
              : tab === "campaigns"
                ? cols(
                    "id",
                    "name",
                    "version",
                    "priority",
                    "stack_group",
                    "starts_at",
                    "ends_at",
                    "definition",
                  )
                : tab === "members"
                  ? cols(
                      "customer_id",
                      "consent",
                      "consent_reference",
                      "retention_until",
                      "anonymized_at",
                    )
                  : tab === "loyalty-policies"
                    ? cols(
                        "version",
                        "starts_at",
                        "spend_per_point",
                        "redemption_value",
                        "expiry_days",
                        "tiers",
                      )
                    : (rows[0]
                        ? Object.keys(rows[0])
                        : ["code", "name", "balance"]
                      ).map((key) => ({
                        key,
                        label: key.replaceAll("_", " "),
                      }));
  return (
    <div className="space-y-5 text-slate-800">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[10px] font-bold uppercase tracking-[.2em] text-emerald-700">
            Retailcore / Financial control & commerce
          </p>
          <h2 className="mt-2 text-3xl font-semibold">
            Accounting, loyalty & campaigns
          </h2>
          <p className="mt-2 text-xs text-slate-500">
            Balanced postings. Versioned rules. Traceable corrections.
          </p>
        </div>
        <label className="text-xs">
          Branch
          <select
            className={inputClass}
            value={branch}
            disabled={busy || !!selected}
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
      <div className="flex justify-between rounded-lg border border-amber-200 bg-amber-50 p-4 text-xs">
        <span>
          Tax rates, accounting mappings and point policies require explicit
          business and legal verification.
        </span>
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
        <p role="alert" className="rounded bg-red-50 p-4 text-sm text-red-800">
          {error} Review the source document and refresh before retrying.
        </p>
      )}
      {notice && (
        <p
          role="status"
          className="rounded bg-emerald-50 p-3 text-xs text-emerald-900"
        >
          {notice}
        </p>
      )}
      <nav aria-label="Financial modules" className="flex flex-wrap gap-2">
        {nav.map((t) => (
          <button
            key={t}
            className={
              "min-h-10 rounded-lg px-4 text-xs font-semibold " +
              (tab === t
                ? "bg-slate-900 text-white"
                : "border border-slate-200 bg-white")
            }
            onClick={() => setTab(t)}
          >
            {t.replaceAll("-", " ")}
          </button>
        ))}
      </nav>
      <div className="flex flex-wrap gap-3">
        <input
          className={inputClass + " max-w-xs"}
          aria-label="Financial source or product search"
          placeholder="Search source reference / product…"
          value={q}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          className="rounded border px-4 text-xs"
          disabled={busy}
          onClick={reload}
        >
          Refresh
        </button>
        <CsvButton rows={rows} name={"retailcore-" + tab} />
      </div>
      {tab === "reports" && (
        <div className="flex flex-wrap gap-3">
          <select
            aria-label="Financial report"
            className={inputClass + " max-w-56"}
            value={report}
            onChange={(e) => setReport(e.target.value)}
          >
            {[
              "trial-balance",
              "profit-loss",
              "balance-sheet",
              "cash-flow",
              "receivables",
              "reconciliation",
              "valuation-reconciliation",
              "source-gaps",
            ].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
          <label className="text-xs">
            From
            <input
              type="date"
              required
              className={inputClass}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="text-xs">
            As of / to
            <input
              type="date"
              required
              className={inputClass}
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
        </div>
      )}
      <DataTable
        rows={rows}
        columns={tableColumns}
        {...(["journals", "periods", "period-actions"].includes(tab)
          ? {
              onSelect: (row: Row) =>
                void run(async () =>
                  setSelected(
                    tab === "journals"
                      ? await api.journal(String(row.id))
                      : row,
                  ),
                ),
            }
          : {})}
      />
      <div className="flex justify-between text-xs">
        <button
          className="min-h-10 rounded border px-4"
          disabled={page <= 1 || busy}
          onClick={() => setPage((p) => p - 1)}
        >
          Previous
        </button>
        <span>
          {total} records · Page {page} · report row limits are documented
        </span>
        <button
          className="min-h-10 rounded border px-4"
          disabled={page * 25 >= total || busy || tab === "reports"}
          onClick={() => setPage((p) => p + 1)}
        >
          Next
        </button>
      </div>
      {tab === "accounts" &&
        can("settings.manage") &&
        form(
          "Add chart of accounts entry",
          [
            field("code", "Account code"),
            field("name", "Account name"),
            field("category", "Category", {
              type: "select",
              options: [
                "asset",
                "liability",
                "equity",
                "revenue",
                "expense",
              ].map((value) => ({ value, label: value })),
            }),
            field("control", "Control designation", {
              type: "select",
              options: [
                "none",
                "cash",
                "receivable",
                "payable",
                "inventory",
                "tax",
              ].map((value) => ({ value, label: value })),
            }),
          ],
          "Create account",
          async (v, event) => {
            await mutate("account", {
              ...v,
              sourceEvent: event,
              branchId: branch,
            });
          },
        )}
      {tab === "periods" &&
        can("finance.periods.manage") &&
        form(
          "Open a non-overlapping fiscal period",
          [
            field("name", "Period name"),
            field("startsOn", "Starts on", { type: "date" }),
            field("endsOn", "Ends on", { type: "date" }),
          ],
          "Create fiscal period",
          async (v, event) => {
            await mutate("period", {
              ...v,
              sourceEvent: event,
              branchId: branch,
            });
          },
        )}
      {tab === "mappings" &&
        can("settings.manage") &&
        form(
          "Activate transactional source accounting",
          [
            field("startsAt", "Explicit cutover timestamp", {
              type: "text",
              hint: "ISO timestamp with offset; existing sources are not silently backfilled.",
            }),
            ...accountRoles.map((role) =>
              field(role, role.replaceAll("_", " ") + " account", {
                type: "select",
                options: accounts.map((a) => ({
                  value: String(a.id),
                  label: String(a.code) + " · " + String(a.name),
                })),
              }),
            ),
          ],
          "Activate / update explicit mappings",
          async (v, event) => {
            await mutate("profile", {
              sourceEvent: event,
              branchId: branch,
              enabled: true,
              startsAt: v.startsAt,
              mappings: accountRoles.map((role) => ({
                role,
                accountId: v[role],
              })),
            });
          },
        )}
      {tab === "journals" && can("finance.post") && (
        <JournalComposer
          api={api}
          branch={branch}
          accounts={accounts}
          busy={busy}
          run={run}
          done={() => {
            setNotice("Draft saved; a different finance user must post it.");
            reload();
          }}
        />
      )}
      {tab === "credit-limits" &&
        can("finance.ar.manage") &&
        form(
          "Authorize a customer credit limit",
          [
            field("customerId", "Customer ID"),
            field("limit", "Credit limit · LKR", { type: "number" }),
            field("active", "Authorization", {
              type: "select",
              options: [
                { value: "true", label: "Active" },
                { value: "false", label: "Withdraw" },
              ],
            }),
          ],
          "Record credit authorization",
          async (v, event) => {
            await mutate("credit-limit", {
              sourceEvent: event,
              branchId: branch,
              customerId: v.customerId,
              limit: v.limit,
              active: v.active === "true",
            });
          },
        )}
      {tab === "taxes" &&
        can("settings.manage") &&
        form(
          "Append a verified tax-rule version",
          [
            field("productId", "Product (blank = branch default)", {
              type: "select",
              required: false,
              options: products.map((p) => ({
                value: p.id,
                label: p.sku + " · " + p.name,
              })),
            }),
            field("code", "Tax code"),
            field("version", "Version", { type: "number" }),
            field("rateBps", "Explicit tax basis points", { type: "number" }),
            field("inclusive", "Pricing interpretation", {
              type: "select",
              options: [
                { value: "true", label: "Inclusive" },
                { value: "false", label: "Exclusive" },
              ],
            }),
            field("startsAt", "Effective ISO timestamp"),
            field("legalReference", "Verified accounting / legal reference", {
              type: "textarea",
            }),
          ],
          "Preserve tax version",
          async (v, event) => {
            await mutate("tax", {
              ...v,
              sourceEvent: event,
              branchId: branch,
              productId: v.productId || null,
              version: Number(v.version),
              rateBps: Number(v.rateBps),
              inclusive: v.inclusive === "true",
            });
          },
        )}
      {tab === "campaigns" && can("promotions.manage") && (
        <>
          <CampaignComposer
            api={api}
            branch={branch}
            products={products}
            busy={busy}
            run={run}
            done={reload}
          />
          {form(
            "Promotion stacking and authorization policy",
            [
              field(
                "maxAutoDiscountBps",
                "Maximum automatic discount basis points",
                { type: "number" },
              ),
              field("allowCouponStack", "Coupon stacking", {
                type: "select",
                options: [
                  { value: "true", label: "Allow coupon with campaigns" },
                  { value: "false", label: "Require exclusive coupon use" },
                ],
              }),
            ],
            "Save pricing policy",
            async (v, event) => {
              await mutate("pricing-policy", {
                sourceEvent: event,
                branchId: branch,
                maxAutoDiscountBps: Number(v.maxAutoDiscountBps),
                allowCouponStack: v.allowCouponStack === "true",
              });
            },
          )}
        </>
      )}
      {tab === "loyalty-policies" && can("loyalty.manage") && (
        <LoyaltyComposer
          api={api}
          branch={branch}
          busy={busy}
          run={run}
          done={reload}
        />
      )}
      {tab === "members" && can("loyalty.manage") && (
        <>
          <div className="flex gap-3">
            <label className="flex-1 text-xs">
              Customer ID
              <input
                className={inputClass}
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
              />
            </label>
            <ActionButton
              busy={busy}
              run={run}
              action={async () =>
                setMember(await api.customer({ branchId: branch, customerId }))
              }
            >
              Load profile, history & points
            </ActionButton>
          </div>
          {member && (
            <>
              <DataTable
                rows={[member]}
                columns={cols(
                  "id",
                  "name",
                  "member_code",
                  "consent",
                  "balance",
                  "available",
                  "netSpend",
                  "retention_until",
                )}
              />
              {form(
                "Record explicit loyalty consent",
                [
                  field("consent", "Consent", {
                    type: "select",
                    options: [
                      { value: "true", label: "Consent given" },
                      { value: "false", label: "Consent withdrawn" },
                    ],
                  }),
                  field("consentReference", "Consent evidence reference"),
                  field(
                    "legacyPoints",
                    "Verified legacy opening points (first enrollment only)",
                    { required: false },
                  ),
                ],
                "Record consent and retention deadline",
                async (v, event) => {
                  await mutate("member", {
                    sourceEvent: event,
                    branchId: branch,
                    customerId,
                    consent: v.consent === "true",
                    consentReference: v.consentReference,
                    ...(v.legacyPoints ? { legacyPoints: v.legacyPoints } : {}),
                  });
                  setMember(
                    await api.customer({ branchId: branch, customerId }),
                  );
                },
              )}
              <div className="my-4">
                <ActionButton
                  busy={busy}
                  run={run}
                  action={async (event) => {
                    await mutate("loyalty-expire", {
                      sourceEvent: event,
                      branchId: branch,
                      customerId,
                    });
                    setMember(
                      await api.customer({ branchId: branch, customerId }),
                    );
                  }}
                >
                  Expire due points
                </ActionButton>
              </div>
              {form(
                "Anonymize after retention deadline",
                [
                  field("reason", "Privacy / retention reason", {
                    type: "textarea",
                  }),
                ],
                "Anonymize contact fields; retain legal source history",
                async (v, event) => {
                  await mutate("anonymize", {
                    sourceEvent: event,
                    branchId: branch,
                    customerId,
                    reason: v.reason,
                  });
                  setMember(
                    await api.customer({ branchId: branch, customerId }),
                  );
                },
              )}
              <DataTable
                rows={
                  Array.isArray(member.purchases)
                    ? (member.purchases as Row[])
                    : []
                }
                columns={cols("receipt_number", "total", "tax", "created_at")}
              />
              <DataTable
                rows={
                  Array.isArray(member.events) ? (member.events as Row[]) : []
                }
                columns={cols(
                  "kind",
                  "points",
                  "value",
                  "expires_at",
                  "created_at",
                )}
              />
            </>
          )}
        </>
      )}
      {selected && (
        <InventoryModal
          title={tab + " · " + String(selected.id).slice(0, 8)}
          onClose={() => {
            if (!busy) setSelected(null);
          }}
        >
          <p className="mb-4 break-all text-xs">
            {String(
              selected.description ?? selected.name ?? selected.reason ?? "",
            )}{" "}
            · {String(selected.state)}
          </p>
          {tab === "journals" && (
            <>
              <DataTable
                rows={
                  Array.isArray(selected.lines) ? (selected.lines as Row[]) : []
                }
                columns={cols(
                  "code",
                  "name",
                  "category",
                  "debit",
                  "credit",
                  "customer_id",
                  "supplier_id",
                )}
              />
              <p className="my-4 break-all text-xs">
                Source {String(selected.source_kind)} ·{" "}
                {String(selected.source_ref)} · {String(selected.source_hash)}
              </p>
              {selected.state === "draft" && can("finance.post") && (
                <ActionButton
                  busy={busy}
                  run={run}
                  action={async (event) => {
                    await mutate(
                      "journal-post",
                      { sourceEvent: event, branchId: branch },
                      String(selected.id),
                    );
                  }}
                >
                  Post as independent finance reviewer
                </ActionButton>
              )}
              {selected.state === "draft" &&
                form(
                  "Cancel an unposted draft",
                  [field("reason", "Reason")],
                  "Cancel draft",
                  async (v, event) => {
                    await mutate(
                      "journal-cancel",
                      { sourceEvent: event, branchId: branch, ...v },
                      String(selected.id),
                    );
                  },
                )}
              {selected.state === "posted" &&
                can("finance.post") &&
                form(
                  "Prepare authorized reversal",
                  [
                    field("date", "New open-period date", { type: "date" }),
                    field("reason", "Correction reason", { type: "textarea" }),
                  ],
                  "Create reversing draft for independent posting",
                  async (v, event) => {
                    const reversal = await mutate(
                      "reverse",
                      { sourceEvent: event, branchId: branch, ...v },
                      String(selected.id),
                    );
                    setSelected(await api.journal(reversal.id));
                  },
                )}
            </>
          )}
          {tab === "periods" &&
            can("finance.periods.manage") &&
            form(
              selected.state === "open"
                ? "Close a reconciled fiscal period"
                : "Request controlled period reopening",
              [
                field("reason", "Review / correction reason", {
                  type: "textarea",
                }),
              ],
              selected.state === "open"
                ? "Close period"
                : "Request independent reopen approval",
              async (v, event) => {
                await mutate(
                  selected.state === "open" ? "period-close" : "period-reopen",
                  { sourceEvent: event, branchId: branch, ...v },
                  String(selected.id),
                );
                setSelected(null);
              },
            )}
          {tab === "period-actions" &&
            selected.state === "pending" &&
            can("finance.periods.manage") &&
            form(
              "Independent reopening decision",
              [
                field("approved", "Decision", {
                  type: "select",
                  options: [
                    { value: "true", label: "Approve" },
                    { value: "false", label: "Reject" },
                  ],
                }),
                field("reason", "Review evidence", { type: "textarea" }),
              ],
              "Record reopening decision",
              async (v, event) => {
                await mutate(
                  "period-decide",
                  {
                    sourceEvent: event,
                    branchId: branch,
                    approved: v.approved === "true",
                    reason: v.reason,
                  },
                  String(selected.id),
                );
                setSelected(null);
              },
            )}
        </InventoryModal>
      )}
    </div>
  );
}
