import { useRef, useState, type FormEvent } from "react";
import { FinanceApi } from "@retail/api-client";
import { inputClass, primaryClass, type Run } from "../inventory/widgets.js";
type Row = Record<string, unknown>;
export function JournalComposer({
  api,
  branch,
  accounts,
  busy,
  run,
  done,
}: {
  api: FinanceApi;
  branch: string;
  accounts: Row[];
  busy: boolean;
  run: Run;
  done: () => void;
}) {
  const [date, setDate] = useState(""),
    [sourceRef, setReference] = useState(""),
    [description, setDescription] = useState(""),
    [flow, setFlow] = useState("operating"),
    [lines, setLines] = useState([
      { accountId: "", debit: "", credit: "", customerId: "", supplierId: "" },
      { accountId: "", debit: "", credit: "", customerId: "", supplierId: "" },
    ]),
    event = useRef(crypto.randomUUID());
  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.command("journal", {
        sourceEvent: event.current,
        branchId: branch,
        date,
        sourceRef,
        description,
        flow,
        lines: lines.map((l) => ({
          accountId: l.accountId,
          debit: l.debit || "0",
          credit: l.credit || "0",
          ...(l.customerId ? { customerId: l.customerId } : {}),
          ...(l.supplierId ? { supplierId: l.supplierId } : {}),
        })),
      });
      event.current = crypto.randomUUID();
      done();
    });
  };
  return (
    <form
      onSubmit={send}
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
    >
      <h3 className="text-lg font-semibold">
        Prepare expense, adjustment, credit or AR journal
      </h3>
      <div className="grid gap-3 md:grid-cols-4">
        <label className="text-xs">
          Accounting date
          <input
            type="date"
            required
            className={inputClass}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Source document / evidence reference
          <input
            required
            className={inputClass}
            value={sourceRef}
            onChange={(e) => setReference(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Description / correction reason
          <input
            required
            className={inputClass}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Cash flow classification
          <select
            className={inputClass}
            value={flow}
            onChange={(e) => setFlow(e.target.value)}
          >
            {["operating", "investing", "financing", "noncash"].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      </div>
      {lines.map((line, i) => (
        <div
          key={i}
          className="grid gap-2 rounded-lg bg-slate-50 p-3 md:grid-cols-5"
        >
          {["accountId", "debit", "credit", "customerId", "supplierId"].map(
            (key) => (
              <label className="text-xs" key={key}>
                {
                  (
                    {
                      accountId: "Account",
                      debit: "Debit · LKR",
                      credit: "Credit · LKR",
                      customerId: "Customer ID for AR",
                      supplierId: "Supplier ID for AP",
                    } as Record<string, string>
                  )[key]
                }
                {key === "accountId" ? (
                  <select
                    required
                    className={inputClass}
                    value={line.accountId}
                    onChange={(e) =>
                      setLines((rows) =>
                        rows.map((r, n) =>
                          n === i ? { ...r, accountId: e.target.value } : r,
                        ),
                      )
                    }
                  >
                    <option value="">Choose account</option>
                    {accounts.map((a) => (
                      <option key={String(a.id)} value={String(a.id)}>
                        {String(a.code)} · {String(a.name)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className={inputClass}
                    inputMode={
                      ["debit", "credit"].includes(key) ? "decimal" : "text"
                    }
                    value={line[key as keyof typeof line]}
                    onChange={(e) =>
                      setLines((rows) =>
                        rows.map((r, n) =>
                          n === i ? { ...r, [key]: e.target.value } : r,
                        ),
                      )
                    }
                  />
                )}
              </label>
            ),
          )}
        </div>
      ))}
      <div className="flex gap-3">
        <button
          type="button"
          disabled={busy || lines.length >= 200}
          className="rounded border px-4 text-xs"
          onClick={() =>
            setLines((l) => [
              ...l,
              {
                accountId: "",
                debit: "",
                credit: "",
                customerId: "",
                supplierId: "",
              },
            ])
          }
        >
          Add line
        </button>
        <button
          type="button"
          disabled={busy || lines.length <= 2}
          className="rounded border px-4 text-xs"
          onClick={() => setLines((l) => l.slice(0, -1))}
        >
          Remove last line
        </button>
        <button disabled={busy} className={primaryClass}>
          Save balanced draft
        </button>
      </div>
      <p className="text-xs text-slate-500">
        The server requires equal debits and credits, explicit counterparty
        dimensions and current AR limits. A different finance user posts the
        immutable draft.
      </p>
    </form>
  );
}
export function CampaignComposer({
  api,
  branch,
  products,
  busy,
  run,
  done,
}: {
  api: FinanceApi;
  branch: string;
  products: { id: string; sku: string; name: string }[];
  busy: boolean;
  run: Run;
  done: () => void;
}) {
  const [kind, setKind] = useState("percent"),
    [name, setName] = useState(""),
    [version, setVersion] = useState(""),
    [priority, setPriority] = useState(""),
    [group, setGroup] = useState(""),
    [stack, setStack] = useState(false),
    [from, setFrom] = useState(""),
    [to, setTo] = useState(""),
    [supersedes, setSupersedes] = useState(""),
    [selected, setSelected] = useState<string[]>([]),
    [amount, setAmount] = useState(""),
    [bps, setBps] = useState(""),
    [quantity, setQuantity] = useState(""),
    [buy, setBuy] = useState(""),
    [free, setFree] = useState(""),
    [bundleQty, setBundleQty] = useState<Record<string, string>>({}),
    event = useRef(crypto.randomUUID());
  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const definition =
        kind === "bundle"
          ? {
              kind,
              items: selected.map((productId) => ({
                productId,
                quantity: Number(bundleQty[productId]),
              })),
              bundlePrice: amount,
            }
          : kind === "percent"
            ? { kind, products: selected, bps: Number(bps) }
            : kind === "fixed"
              ? { kind, products: selected, amount }
              : kind === "quantity"
                ? {
                    kind,
                    products: selected,
                    minimum: quantity,
                    bps: Number(bps),
                  }
                : kind === "mix"
                  ? {
                      kind,
                      products: selected,
                      quantity: Number(quantity),
                      bundlePrice: amount,
                    }
                  : {
                      kind,
                      products: selected,
                      buy: Number(buy),
                      free: Number(free),
                    };
      await api.command("campaign", {
        sourceEvent: event.current,
        branchId: branch,
        name,
        version: Number(version),
        priority: Number(priority),
        stackGroup: group,
        stackable: stack,
        startsAt: new Date(from).toISOString(),
        endsAt: new Date(to).toISOString(),
        ...(supersedes ? { supersedesId: supersedes } : {}),
        definition,
      });
      event.current = crypto.randomUUID();
      done();
    });
  };
  const input = (
    label: string,
    value: string,
    set: (s: string) => void,
    type = "text",
  ) => (
    <label className="text-xs">
      {label}
      <input
        required
        className={inputClass}
        type={type}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
  return (
    <form
      onSubmit={send}
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
    >
      <h3 className="font-semibold">Versioned campaign</h3>
      <div className="grid gap-3 md:grid-cols-4">
        {input("Name", name, setName)}
        {input("Version", version, setVersion, "number")}
        {input("Priority (higher first)", priority, setPriority, "number")}
        {input("Conflict group", group, setGroup)}
        {input("Starts", from, setFrom, "datetime-local")}
        {input("Ends", to, setTo, "datetime-local")}
        <label className="text-xs">
          Offer type
          <select
            className={inputClass}
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            {["percent", "fixed", "quantity", "bogo", "mix", "bundle"].map(
              (k) => (
                <option key={k}>{k}</option>
              ),
            )}
          </select>
        </label>
        <label className="text-xs">
          Superseded campaign ID (optional)
          <input
            className={inputClass}
            value={supersedes}
            onChange={(e) => setSupersedes(e.target.value)}
          />
        </label>
        {["percent", "quantity"].includes(kind) &&
          input("Discount basis points", bps, setBps, "number")}
        {["fixed", "bundle", "mix"].includes(kind) &&
          input(
            kind === "fixed"
              ? "Fixed basket discount · LKR"
              : "Group price · LKR",
            amount,
            setAmount,
          )}
        {["quantity", "mix"].includes(kind) &&
          input("Qualifying quantity", quantity, setQuantity, "number")}
        {kind === "bogo" && (
          <>
            {input("Buy quantity", buy, setBuy, "number")}
            {input("Free quantity", free, setFree, "number")}
          </>
        )}
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={stack}
            onChange={(e) => setStack(e.target.checked)}
          />
          Allow stacking in this group
        </label>
      </div>
      <div className="grid max-h-64 gap-2 overflow-auto sm:grid-cols-2">
        {products.map((product) => (
          <label
            className="flex items-center gap-2 rounded border border-slate-200 p-3 text-xs"
            key={product.id}
          >
            <input
              type="checkbox"
              checked={selected.includes(product.id)}
              onChange={(e) =>
                setSelected((ids) =>
                  e.target.checked
                    ? [...ids, product.id]
                    : ids.filter((id) => id !== product.id),
                )
              }
            />
            <span className="flex-1">
              {product.sku} · {product.name}
            </span>
            {kind === "bundle" && selected.includes(product.id) && (
              <input
                aria-label={"Bundle quantity " + product.sku}
                className={inputClass + " max-w-20"}
                required
                type="number"
                min="1"
                value={bundleQty[product.id] ?? ""}
                onChange={(e) =>
                  setBundleQty((v) => ({ ...v, [product.id]: e.target.value }))
                }
              />
            )}
          </label>
        ))}
      </div>
      <button disabled={busy || !selected.length} className={primaryClass}>
        Save immutable campaign version
      </button>
      <p className="text-xs text-slate-500">
        Search products above to narrow selection. Conditional BOGO/bundle/mix
        offers require whole-unit products. Quote snapshots retain campaign IDs
        and exact allocated discounts.
      </p>
    </form>
  );
}
export function LoyaltyComposer({
  api,
  branch,
  busy,
  run,
  done,
}: {
  api: FinanceApi;
  branch: string;
  busy: boolean;
  run: Run;
  done: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({}),
    [tiers, setTiers] = useState([
      { name: "", minimumSpend: "", multiplier: "" },
    ]),
    event = useRef(crypto.randomUUID());
  const numeric = [
    "version",
    "maxRedemptionBps",
    "expiryDays",
    "retentionDays",
  ];
  const fields = [
    ["version", "Policy version"],
    ["startsAt", "Effective timestamp"],
    ["spendPerPoint", "LKR spend per point"],
    ["redemptionValue", "LKR value per redeemed point"],
    ["maxRedemptionBps", "Maximum redemption basis points"],
    ["expiryDays", "Point expiry days"],
    ["retentionDays", "Consent retention days"],
  ];
  return (
    <form
      className="space-y-4 rounded-xl border bg-white p-5"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          const body: Record<string, unknown> = {
            ...values,
            startsAt: new Date(values.startsAt ?? "").toISOString(),
          };
          for (const key of numeric) body[key] = Number(values[key]);
          await api.command("loyalty-policy", {
            ...body,
            sourceEvent: event.current,
            branchId: branch,
            tiers: tiers.map((t) => ({
              ...t,
              multiplier: Number(t.multiplier),
            })),
          });
          event.current = crypto.randomUUID();
          done();
        });
      }}
    >
      <h3 className="font-semibold">Versioned consent-based loyalty program</h3>
      <div className="grid gap-3 md:grid-cols-3">
        {fields.map(([name, label]) => (
          <label className="text-xs" key={name}>
            {label}
            <input
              className={inputClass}
              required
              type={
                name === "startsAt"
                  ? "datetime-local"
                  : numeric.includes(name!)
                    ? "number"
                    : "text"
              }
              value={values[name!] ?? ""}
              onChange={(e) =>
                setValues((v) => ({ ...v, [name!]: e.target.value }))
              }
            />
          </label>
        ))}
      </div>
      {tiers.map((tier, i) => (
        <div className="grid gap-3 sm:grid-cols-3" key={i}>
          {(["name", "minimumSpend", "multiplier"] as const).map((key) => (
            <label className="text-xs" key={key}>
              {key === "name"
                ? "Tier name"
                : key === "minimumSpend"
                  ? "Net lifetime spend threshold · LKR"
                  : "Earning multiplier"}
              <input
                className={inputClass}
                required
                value={tier[key]}
                onChange={(e) =>
                  setTiers((rows) =>
                    rows.map((r, n) =>
                      n === i ? { ...r, [key]: e.target.value } : r,
                    ),
                  )
                }
              />
            </label>
          ))}
        </div>
      ))}
      <div className="flex gap-3">
        <button
          type="button"
          disabled={busy || tiers.length >= 10}
          className="rounded border px-4 text-xs"
          onClick={() =>
            setTiers((t) => [
              ...t,
              { name: "", minimumSpend: "", multiplier: "" },
            ])
          }
        >
          Add tier
        </button>
        <button disabled={busy} className={primaryClass}>
          Save program version
        </button>
      </div>
      <p className="text-xs text-slate-500">
        Include an explicit zero-spend base tier. The program does not infer
        consent or import unverifiable legacy opening points.
      </p>
    </form>
  );
}
