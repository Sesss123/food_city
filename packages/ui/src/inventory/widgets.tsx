import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type FormEvent,
} from "react";
export const inputClass =
  "w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-emerald-600 focus:outline-2 focus:outline-emerald-200";
export const primaryClass =
  "min-h-11 rounded-lg bg-emerald-800 px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-40";
export interface FormField {
  name: string;
  label: string;
  type?: "text" | "number" | "date" | "select" | "textarea";
  options?: { value: string; label: string }[];
  value?: string;
  required?: boolean;
  hint?: string;
}
export type Run = (work: () => Promise<void>) => Promise<boolean>;
export function OperationForm({
  title,
  fields,
  submit,
  run,
  busy,
  onSubmit,
}: {
  title: string;
  fields: FormField[];
  submit: string;
  run: Run;
  busy: boolean;
  onSubmit: (values: Record<string, string>, event: string) => Promise<void>;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
      Object.fromEntries(fields.map((f) => [f.name, f.value ?? ""])),
    ),
    event = useRef(crypto.randomUUID());
  async function send(e: FormEvent) {
    e.preventDefault();
    const completed = await run(async () => {
      await onSubmit(values, event.current);
    });
    if (completed) event.current = crypto.randomUUID();
  }
  return (
    <form
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-5"
      onSubmit={(e) => void send(e)}
    >
      <h3 className="text-base font-semibold text-slate-900">{title}</h3>
      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map((f) => (
          <label
            className={
              "block text-xs font-semibold text-slate-600 " +
              (f.type === "textarea" ? "sm:col-span-2" : "")
            }
            key={f.name}
          >
            {f.label}
            {f.type === "select" ? (
              <select
                className={inputClass + " mt-1.5"}
                value={values[f.name] ?? ""}
                required={f.required !== false}
                disabled={busy}
                onChange={(e) =>
                  setValues((v) => ({ ...v, [f.name]: e.target.value }))
                }
              >
                <option value="">Choose…</option>
                {f.options?.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : f.type === "textarea" ? (
              <textarea
                className={inputClass + " mt-1.5"}
                value={values[f.name] ?? ""}
                required={f.required !== false}
                disabled={busy}
                onChange={(e) =>
                  setValues((v) => ({ ...v, [f.name]: e.target.value }))
                }
              />
            ) : (
              <input
                className={inputClass + " mt-1.5"}
                type={f.type ?? "text"}
                value={values[f.name] ?? ""}
                step={f.type === "number" ? "any" : undefined}
                required={f.required !== false}
                disabled={busy}
                onChange={(e) =>
                  setValues((v) => ({ ...v, [f.name]: e.target.value }))
                }
              />
            )}
            <small className="mt-1 block font-normal text-slate-400">
              {f.hint}
            </small>
          </label>
        ))}
      </div>
      <button className={primaryClass} disabled={busy}>
        {busy ? "Processing…" : submit}
      </button>
      <p className="text-[10px] text-slate-400">
        Source event {event.current}. A retry retains this event; inspect
        history before starting another request.
      </p>
    </form>
  );
}
export function ActionButton({
  children,
  busy,
  run,
  action,
  secondary = false,
  disabled = false,
}: {
  children: ReactNode;
  busy: boolean;
  run: Run;
  action: (event: string) => Promise<void>;
  secondary?: boolean;
  disabled?: boolean;
}) {
  const event = useRef(crypto.randomUUID());
  return (
    <button
      type="button"
      className={
        secondary
          ? "min-h-11 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 disabled:opacity-40"
          : primaryClass
      }
      disabled={busy || disabled}
      onClick={() =>
        void run(async () => {
          await action(event.current);
          event.current = crypto.randomUUID();
        })
      }
    >
      {children}
    </button>
  );
}
function display(value: unknown) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
export function DataTable({
  rows,
  columns,
  onSelect,
  empty = "No records for this scope.",
}: {
  rows: Record<string, unknown>[];
  columns: { key: string; label: string }[];
  onSelect?: ((row: Record<string, unknown>) => void) | undefined;
  empty?: string;
}) {
  return (
    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full text-left text-xs">
        <thead className="border-b border-slate-200 bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500">
          <tr>
            {columns.map((c) => (
              <th
                scope="col"
                className="whitespace-nowrap px-4 py-3"
                key={c.key}
              >
                {c.label}
              </th>
            ))}
            {onSelect && (
              <th scope="col" className="px-4 py-3">
                Details
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((row, i) => (
            <tr
              key={typeof row.id === "string" ? row.id : i}
              className="hover:bg-emerald-50/40"
            >
              {columns.map((c) => (
                <td
                  className="max-w-64 px-4 py-3.5 align-top text-slate-700"
                  key={c.key}
                >
                  {c.key === "state" || c.key === "kind" ? (
                    <span className="inline-block whitespace-nowrap rounded-md bg-slate-100 px-2 py-1 text-[10px] font-semibold text-slate-600">
                      {display(row[c.key])}
                    </span>
                  ) : (
                    <span title={display(row[c.key])}>
                      {c.key === "id" && typeof row[c.key] === "string"
                        ? String(row[c.key]).slice(0, 8)
                        : display(row[c.key])}
                    </span>
                  )}
                </td>
              ))}
              {onSelect && (
                <td className="px-4 py-3">
                  <button
                    className="min-h-9 rounded-md border border-emerald-200 px-3 text-xs font-semibold text-emerald-800"
                    onClick={() => onSelect(row)}
                  >
                    Open
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && (
        <p className="p-8 text-center text-sm text-slate-400">{empty}</p>
      )}
    </div>
  );
}
export function InventoryModal({
  title,
  onClose,
  children,
  busy = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = () => {
    if (busy) return;
    ref.current?.close();
    onClose();
  };
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="fixed inset-0 m-auto max-h-[90vh] w-[min(1000px,94vw)] overflow-auto rounded-2xl border border-slate-200 bg-slate-50 p-6 text-slate-800 shadow-2xl backdrop:bg-slate-950/50"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
    >
      <div className="mb-5 flex items-center justify-between gap-4">
        <h2 className="text-xl font-semibold">{title}</h2>
        <button
          className="min-h-10 min-w-10 rounded-lg border border-slate-200 bg-white text-xl"
          onClick={dismiss}
          aria-label="Close inventory dialog"
          disabled={busy}
        >
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}
export function CsvButton({
  rows,
  name,
}: {
  rows: Record<string, unknown>[];
  name: string;
}) {
  return (
    <button
      className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs"
      disabled={!rows.length}
      onClick={() => {
        const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))],
          cell = (v: unknown) =>
            '"' +
            display(v)
              .replaceAll('"', '""')
              .replace(/^\s*[=+@-]/, "'$&") +
            '"',
          csv = [
            keys.map(cell).join(","),
            ...rows.map((r) => keys.map((k) => cell(r[k])).join(",")),
          ].join("\r\n"),
          url = URL.createObjectURL(
            new Blob([csv], { type: "text/csv;charset=utf-8" }),
          );
        const a = document.createElement("a");
        a.href = url;
        a.download = name + ".csv";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }}
    >
      Export displayed report
    </button>
  );
}
