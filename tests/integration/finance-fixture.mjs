import { randomUUID } from "node:crypto";
export async function enableAccounting(r) {
  const { FinanceService } =
      await import("../../apps/api/dist/finance/service.js"),
    finance = new FinanceService(r.access),
    base = () => ({ sourceEvent: randomUUID(), branchId: r.branch }),
    mappings = [];
  for (const role of [
    "cash",
    "cash_clearing",
    "card",
    "qr",
    "revenue",
    "output_tax",
    "input_tax",
    "inventory",
    "cogs",
    "grni",
    "payable",
    "supplier_settlement",
    "variance",
    "transfer_clearing",
  ]) {
    const category =
        role === "revenue"
          ? "revenue"
          : ["cogs", "variance"].includes(role)
            ? "expense"
            : ["output_tax", "grni", "payable"].includes(role)
              ? "liability"
              : "asset",
      control = ["cash", "cash_clearing", "supplier_settlement"].includes(role)
        ? "cash"
        : role === "inventory"
          ? "inventory"
          : role === "payable"
            ? "payable"
            : ["output_tax", "input_tax"].includes(role)
              ? "tax"
              : "none";
    const account = await finance.account(
      r.owner,
      { ...base(), code: role, name: "Fixture " + role, category, control },
      randomUUID(),
    );
    mappings.push({ role, accountId: account.id });
  }
  const year = new Date().getUTCFullYear();
  await finance.period(
    r.owner,
    {
      ...base(),
      name: "Explicit fixture period",
      startsOn: year + "-01-01",
      endsOn: year + "-12-31",
    },
    randomUUID(),
  );
  await finance.profile(
    r.owner,
    {
      ...base(),
      enabled: true,
      startsAt: new Date(Date.now() - 86400000).toISOString(),
      mappings,
    },
    randomUUID(),
  );
  return finance;
}
