import { useRef, useState, type FormEvent } from "react";
import { type ProcurementDocument, ProcurementApi } from "@retail/api-client";
import { procurementKinds } from "@retail/api-client";
import { inputClass, primaryClass, type Run } from "../inventory/widgets.js";
type Row = { id: string; name: string; sku?: string; unit?: string };
type Line = {
  productId: string;
  quantity: string;
  unitCost: string;
  taxBps: number;
  orderLineId?: string;
  positionId?: string;
  agreementId?: string;
};
export function PurchaseComposer({
  api,
  branch,
  suppliers,
  products,
  run,
  busy,
  done,
}: {
  api: ProcurementApi;
  branch: string;
  suppliers: Row[];
  products: Row[];
  run: Run;
  busy: boolean;
  done: () => void;
}) {
  const [kind, setKind] =
      useState<(typeof procurementKinds)[number]>("requisition"),
    [supplierId, setSupplier] = useState(""),
    [reference, setReference] = useState(""),
    [reason, setReason] = useState(""),
    [parentId, setParent] = useState(""),
    [revisionOf, setRevision] = useState(""),
    [parent, setParentDoc] = useState<ProcurementDocument | null>(null),
    [dueOn, setDue] = useState(""),
    [expectedOn, setExpected] = useState(""),
    [amount, setAmount] = useState(""),
    [lines, setLines] = useState<Line[]>([
      { productId: "", quantity: "", unitCost: "", taxBps: 0 },
    ]);
  const source = useRef(crypto.randomUUID());
  const change = (index: number, part: Partial<Line>) =>
    setLines((current) =>
      current.map((l, i) => (i === index ? { ...l, ...part } : l)),
    );
  const loadParent = () =>
    void run(async () => {
      const doc = await api.document(parentId);
      setParentDoc(doc);
      setSupplier(String(doc.supplier_id));
      setLines(
        doc.lines.map((l) => ({
          productId: String(l.product_id),
          quantity: String(l.quantity),
          unitCost: String(l.unit_cost),
          taxBps: Number(l.tax_bps),
          orderLineId: String(l.id),
        })),
      );
    });
  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.command("create", {
        sourceEvent: source.current,
        branchId: branch,
        kind,
        supplierId,
        reference,
        reason,
        ...(parentId ? { parentId } : {}),
        ...(revisionOf ? { revisionOf } : {}),
        dueOn: dueOn || null,
        expectedOn: expectedOn || null,
        ...(kind === "payment" ? { amount } : {}),
        lines:
          kind === "payment"
            ? []
            : lines.map((l) =>
                Object.fromEntries(
                  Object.entries(l).filter(
                    ([key, value]) =>
                      !["agreementId", "positionId"].includes(key) || !!value,
                  ),
                ),
              ),
      });
      source.current = crypto.randomUUID();
      setReference("");
      done();
    });
  };
  return (
    <form
      onSubmit={send}
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
    >
      <h3 className="text-lg font-semibold">Create purchasing document</h3>
      <div className="grid gap-4 md:grid-cols-3">
        <label className="text-xs">
          Document type
          <select
            className={inputClass}
            value={kind}
            disabled={busy}
            onChange={(e) => {
              setKind(e.target.value as typeof kind);
              setParentDoc(null);
            }}
          >
            {procurementKinds.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          Supplier
          <select
            className={inputClass}
            required
            value={supplierId}
            disabled={busy}
            onChange={(e) => setSupplier(e.target.value)}
          >
            <option value="">Choose supplier</option>
            {suppliers.map((s) => (
              <option value={s.id} key={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs">
          Document / supplier reference
          <input
            className={inputClass}
            required
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Parent document ID
          <input
            className={inputClass}
            value={parentId}
            required={kind !== "requisition"}
            onChange={(e) => setParent(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="rounded-lg border border-slate-300 text-xs"
          disabled={busy || !parentId}
          onClick={loadParent}
        >
          Load parent quantities and prices
        </button>
        <label className="text-xs">
          Revision of document (optional)
          <input
            className={inputClass}
            value={revisionOf}
            onChange={(e) => setRevision(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Expected delivery
          <input
            type="date"
            className={inputClass}
            value={expectedOn}
            onChange={(e) => setExpected(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Invoice due date
          <input
            type="date"
            required={kind === "invoice"}
            className={inputClass}
            value={dueOn}
            onChange={(e) => setDue(e.target.value)}
          />
        </label>
        <label className="text-xs">
          Reason / negotiated terms
          <input
            className={inputClass}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
      </div>
      {kind === "payment" ? (
        <label className="block text-xs">
          Payment amount · LKR
          <input
            className={inputClass}
            required
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      ) : (
        <div className="space-y-3">
          {lines.map((line, i) => (
            <div
              key={i}
              className="grid gap-2 rounded-lg bg-slate-50 p-3 md:grid-cols-6"
            >
              <label className="text-xs">
                Product
                <select
                  className={inputClass}
                  value={line.productId}
                  required
                  disabled={!!parent || busy}
                  onChange={(e) => change(i, { productId: e.target.value })}
                >
                  <option value="">Product</option>
                  {products.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.sku} · {p.name}
                    </option>
                  ))}
                  {parent && !products.some((p) => p.id === line.productId) && (
                    <option value={line.productId}>
                      {String(
                        parent.lines.find(
                          (l) => l.product_id === line.productId,
                        )?.sku ?? line.productId,
                      )}
                    </option>
                  )}
                </select>
              </label>
              <label className="text-xs">
                Base quantity
                <input
                  className={inputClass}
                  required
                  value={line.quantity}
                  onChange={(e) => change(i, { quantity: e.target.value })}
                />
              </label>
              <label className="text-xs">
                Cost / base unit
                <input
                  className={inputClass}
                  required
                  value={line.unitCost}
                  onChange={(e) => change(i, { unitCost: e.target.value })}
                />
              </label>
              <label className="text-xs">
                Tax basis points
                <input
                  className={inputClass}
                  type="number"
                  min="0"
                  max="10000"
                  value={line.taxBps}
                  onChange={(e) =>
                    change(i, { taxBps: Number(e.target.value) })
                  }
                />
              </label>
              <label className="text-xs">
                {kind === "return"
                  ? "Stock position ID"
                  : "Agreement ID (optional)"}
                <input
                  className={inputClass}
                  required={kind === "return"}
                  value={
                    kind === "return"
                      ? (line.positionId ?? "")
                      : (line.agreementId ?? "")
                  }
                  onChange={(e) =>
                    change(
                      i,
                      kind === "return"
                        ? { positionId: e.target.value }
                        : { agreementId: e.target.value },
                    )
                  }
                />
              </label>
              <button
                type="button"
                className="text-xs text-red-700"
                disabled={busy || lines.length === 1}
                onClick={() => setLines((l) => l.filter((_, n) => n !== i))}
              >
                Remove line
              </button>
            </div>
          ))}
          {!parent && (
            <button
              type="button"
              className="min-h-10 rounded border px-4 text-xs"
              disabled={busy || lines.length >= 200}
              onClick={() =>
                setLines((l) => [
                  ...l,
                  { productId: "", quantity: "", unitCost: "", taxBps: 0 },
                ])
              }
            >
              Add product line
            </button>
          )}
        </div>
      )}
      <button className={primaryClass} disabled={busy}>
        Create immutable draft
      </button>
      <p className="text-xs text-slate-500">
        Amounts and taxes are calculated on the server. Load a parent
        requisition/order/invoice before creating dependent documents. Price
        discrepancies require supplier correction or a supplemental approved
        order.
      </p>
      <small className="block text-slate-400">
        Source event {source.current}
      </small>
    </form>
  );
}
