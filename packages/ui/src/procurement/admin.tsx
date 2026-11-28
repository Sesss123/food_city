import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { FinanceApi } from "@retail/api-client";
import { useIdentity } from "../identity.js";
import { FinanceWorkbench } from "../finance/workbench.js";
import { InventoryWorkbench } from "../inventory/workbench.js";
import { ProcurementWorkbench } from "./workbench.js";
import { CatalogWorkbench } from "./catalog.js";
import { GlobalMasterWorkbench } from "./global-master.js";
import { OfflineConflictsWorkbench } from "../sync/offline-conflicts.js";

type Area = "overview" | "catalog" | "procurement" | "inventory" | "finance" | "offline";
const nav = [
  ["overview", "Executive overview", "Live operating picture"],
  ["catalog", "Catalog & pricing", "Products, barcodes and branch prices"],
  ["procurement", "Purchasing & suppliers", "Orders, GRNs and payables"],
  ["inventory", "Inventory & warehouse", "Stock, transfers and alerts"],
  ["finance", "Accounting & commerce", "Ledger, tax, loyalty and promotions"],
  ["offline", "Offline conflicts", "Supervisor review and recovery"],
] as const;

function AdminOverview() {
  const { api: identity, user } = useIdentity();
  const api = useMemo(() => new FinanceApi(identity), [identity]);
  const [branch, setBranch] = useState("");
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10));
  const [to, setTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [data, setData] = useState<{ branches: Awaited<ReturnType<FinanceApi["branches"]>>; rows: Record<string, unknown>[] | null; error: string }>({ branches: [], rows: null, error: "" });
  useEffect(() => { void api.branches().then((branches) => setData((current) => ({ ...current, branches }))).catch((e: unknown) => setData((current) => ({ ...current, error: e instanceof Error ? e.message : "Branch list unavailable" }))); }, [api]);
  const load = async () => { try { const branches = data.branches.length ? data.branches : await api.branches(); const selectedBranch = branch || branches[0]?.id; if (!selectedBranch) { setData({ branches, rows: null, error: "No authorized branch is available for reporting. Provision or assign a branch first." }); return; } const rows = await api.report("profit-loss", { branchId: selectedBranch, from, to, limit: 100 }); setData({ branches, rows, error: "" }); } catch (e) { setData((s) => ({ ...s, error: e instanceof Error ? e.message : "Report unavailable" })); } };
  const totals = (data.rows ?? []).reduce<Record<string, number>>((out, row) => { for (const key of ["revenue", "net_revenue", "gross_profit", "net_income"]) { const value = Number(row[key] ?? 0); if (Number.isFinite(value)) out[key] = (out[key] ?? 0) + value; } return out; }, {});
  return <section className="space-y-6"><div className="flex flex-wrap items-end justify-between gap-4"><div><p className="text-sm font-medium text-emerald-700">Authorized operating data</p><h2 className="text-2xl font-semibold tracking-tight">Good morning, {user?.displayName ?? "operator"}</h2><p className="mt-1 text-sm text-slate-500">Bounded figures from the finance reporting API.</p></div><div className="flex flex-wrap gap-2"><select aria-label="Branch" className="rounded-lg border px-3 py-2 text-sm" value={branch} onChange={(e) => setBranch(e.target.value)}><option value="">All authorized branches</option>{data.branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}</select><input aria-label="From" type="date" className="rounded-lg border px-3 py-2 text-sm" value={from} onChange={(e) => setFrom(e.target.value)} /><input aria-label="To" type="date" className="rounded-lg border px-3 py-2 text-sm" value={to} onChange={(e) => setTo(e.target.value)} /><button className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white" onClick={() => void load()}>Refresh</button></div></div>{data.error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">{data.error}</p>}{!data.rows && !data.error && <div className="rounded-xl border bg-white p-8 text-sm text-slate-500">Refresh to load live KPIs.</div>}{data.rows && <><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{([["Revenue", totals.revenue], ["Net revenue", totals.net_revenue], ["Gross profit", totals.gross_profit], ["Net income", totals.net_income]] as const).map(([label, value]) => <article key={label} className="rounded-xl border bg-white p-5 shadow-sm"><p className="text-sm text-slate-500">{label}</p><p className="mt-2 text-2xl font-semibold">{(value ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p><p className="mt-1 text-xs text-slate-400">Reporting currency · authorized scope</p></article>)}</div><div className="rounded-xl border bg-white p-5 shadow-sm"><h3 className="font-semibold">Profit and loss detail</h3><div className="mt-4 overflow-auto"><table className="min-w-full text-left text-sm"><thead><tr className="border-b text-xs uppercase tracking-wide text-slate-500"><th className="px-3 py-2">Account</th><th className="px-3 py-2">Category</th><th className="px-3 py-2 text-right">Amount</th></tr></thead><tbody>{data.rows.slice(0, 100).map((row, i) => <tr key={String(row.account_id ?? i)} className="border-b last:border-0"><td className="px-3 py-3">{String(row.account_name ?? row.name ?? row.account_id ?? "—")}</td><td className="px-3 py-3 text-slate-500">{String(row.category ?? "—")}</td><td className="px-3 py-3 text-right tabular-nums">{Number(row.amount ?? row.balance ?? 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td></tr>)}</tbody></table></div></div></>}</section>;
}

export function EnterpriseAdmin() {
  const { user } = useIdentity();
  const canReviewOffline = !!user?.permissions.includes("pos.sales.read") && !!user?.permissions.includes("pos.voids.create");
  const visibleNav = canReviewOffline ? nav : nav.filter(([id]) => id !== "offline");
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("module") as Area | null;
  const initialArea: Area = requested && nav.some(([id]) => id === requested) ? requested : "overview";
  const [area, setArea] = useState<Area>(initialArea); const [dark, setDark] = useState(false);
  const selectArea = (next: Area) => { setArea(next); setSearchParams(next === "overview" ? {} : { module: next }); };
  return <div className={dark ? "dark" : ""}><div className="flex min-h-[calc(100vh-8rem)] overflow-hidden rounded-2xl border bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100"><aside className="hidden w-72 shrink-0 border-r bg-white p-4 dark:border-slate-800 dark:bg-slate-900 md:block"><div className="mb-8 px-3"><p className="text-xs font-bold uppercase tracking-[0.2em] text-emerald-700">Retailcore</p><p className="mt-1 text-lg font-semibold">Central administration</p></div><nav aria-label="Administration modules" className="space-y-1">{visibleNav.map(([id, label, hint]) => <button key={id} onClick={() => selectArea(id)} aria-label={label} aria-current={area === id ? "page" : undefined} className={"w-full rounded-xl px-3 py-3 text-left transition " + (area === id ? "bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200" : "hover:bg-slate-100 dark:hover:bg-slate-800")}><span aria-hidden="true" className="block text-sm font-semibold">{label}</span><span aria-hidden="true" className="mt-1 block text-xs text-slate-500">{hint}</span></button>)}</nav><button className="mt-8 w-full rounded-lg border px-3 py-2 text-sm" onClick={() => setDark((v) => !v)}>{dark ? "Use light mode" : "Use dark mode"}</button></aside><main className="min-w-0 flex-1 p-4 sm:p-6 lg:p-8"><div className="mb-5 flex items-center justify-between md:hidden"><select aria-label="Administration module" className="rounded-lg border px-3 py-2 text-sm" value={area} onChange={(e) => selectArea(e.target.value as Area)}>{visibleNav.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select><button className="rounded-lg border px-3 py-2 text-sm" onClick={() => setDark((v) => !v)}>Theme</button></div>{area === "overview" ? <AdminOverview /> : area === "catalog" ? <div className="space-y-8"><CatalogWorkbench /><GlobalMasterWorkbench /></div> : area === "procurement" ? <ProcurementWorkbench /> : area === "inventory" ? <InventoryWorkbench /> : area === "offline" ? <OfflineConflictsWorkbench /> : <FinanceWorkbench />}</main></div></div>;
}
