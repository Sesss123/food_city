import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useIdentity } from "@retail/ui";
import {
  PosApi,
  LocalHardwareBridge,
  type BridgeStatus,
  parsePosReceipt,
  type PosProduct,
  type PosQuote,
  type PosReceipt,
  type PosShift,
  type PosDraft,
  type PosCheckout,
} from "@retail/api-client";
import { readDraft, writeDraft } from "./drafts.js";
import { tenderInput } from "./money.js";
type Line = PosDraft["lines"][number];
type Panel =
  | "pay"
  | "weight"
  | "customer"
  | "held"
  | "refund"
  | "cash"
  | "close"
  | "receipt"
  | "hardware"
  | "quick-add"
  | null;
const format = (value: string) =>
  new Intl.NumberFormat("en-LK", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(value));
const money = (value: string) => "Rs. " + format(value);
const uid = () => crypto.randomUUID();
function Dialog({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => {
      ref.current?.close();
    };
  }, []);
  return (
    <dialog
      className="pos-dialog"
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      aria-label={title}
    >
      <div className="dialog-heading">
        <h2>{title}</h2>
        <button
          aria-label="Close dialog"
          type="button"
          className="icon-button"
          onClick={close}
        >
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}
function Field({
  label,
  value,
  set,
  type = "text",
  required = true,
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  type?: string;
  required?: boolean;
}) {
  return (
    <label className="pos-field">
      {label}
      <input
        value={value}
        onChange={(e) => set(e.target.value)}
        type={type}
        required={required}
        inputMode={type === "number" ? "decimal" : undefined}
        step={type === "number" ? "0.001" : undefined}
      />
    </label>
  );
}
export function Checkout({ sharedDashboards = false }: { sharedDashboards?: boolean } = {}) {
  const [backendState, setBackendState] = useState<
    "checking" | "ready" | "unavailable"
  >("checking");
  const [bridgeToken, setBridgeToken] = useState("");
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus | null>(null);
  const [bridgeMessage, setBridgeMessage] = useState("");
  const bridge = useMemo(
    () => new LocalHardwareBridge(bridgeToken),
    [bridgeToken],
  );
  const printJob = useRef<{ receiptId: string; jobId: string } | null>(null);
  const { api: identity, user } = useIdentity();
  const api = useMemo(() => new PosApi(identity), [identity]);
  useEffect(() => {
    let live = true;
    const check = () =>
      void api
        .health()
        .then((result) => {
          if (live)
            setBackendState(result.status === "ok" ? "ready" : "unavailable");
        })
        .catch(() => {
          if (live) setBackendState("unavailable");
        });
    check();
    const timer = setInterval(check, 15000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [api]);
  const [terminalsLoading, setTerminalsLoading] = useState(true);
  const [terminalsFailed, setTerminalsFailed] = useState(false);
  const [terminals, setTerminals] = useState<
      Awaited<ReturnType<PosApi["terminals"]>>
    >([]),
    [terminal, setTerminal] = useState(""),
    [shift, setShift] = useState<PosShift | null>(null),
    [opening, setOpening] = useState("0.00");
  const [heldId, setHeldId] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]),
    [redeemPoints, setRedeemPoints] = useState("0"),
    [coupon, setCoupon] = useState(""),
    [customer, setCustomer] = useState<{
      id: string;
      name: string;
      points: string;
    } | null>(null),
    [quote, setQuote] = useState<PosQuote | null>(null),
    [quoteVersion, setQuoteVersion] = useState(0),
    [approval, setApproval] = useState("");
  const [products, setProducts] = useState<PosProduct[]>([]),
    [search, setSearch] = useState(""),
    [next, setNext] = useState<string | null>(null),
    [category, setCategory] = useState("all"),
    [barcode, setBarcode] = useState(""),
    [selected, setSelected] = useState(""),
    [unknownBarcode, setUnknownBarcode] = useState(""),
    [quickSku, setQuickSku] = useState(""),
    [quickName, setQuickName] = useState("");
  const [panel, setPanel] = useState<Panel>(null),
    [weighted, setWeighted] = useState<PosProduct | null>(null),
    [weight, setWeight] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [online, setOnline] = useState(navigator.onLine),
    [draftReady, setDraftReady] = useState(false);
  const [pending, setPending] = useState<PosCheckout | null>(null),
    [receipt, setReceipt] = useState<PosReceipt | null>(null),
    [cashReceived, setCashReceived] = useState(""),
    [split, setSplit] = useState<
      { method: "cash" | "card" | "qr"; amount: string }[]
    >([]),
    [paymentMessage, setPaymentMessage] = useState("");
  const [customerQuery, setCustomerQuery] = useState(""),
    [customers, setCustomers] = useState<
      Awaited<ReturnType<PosApi["customers"]>>
    >([]),
    [held, setHeld] = useState<Awaited<ReturnType<PosApi["held"]>>>([]),
    [holdLabel, setHoldLabel] = useState("");
  const [reference, setReference] = useState(""),
    [original, setOriginal] = useState<PosReceipt | null>(null),
    [returnQuantities, setReturnQuantities] = useState<Record<string, string>>(
      {},
    ),
    [reason, setReason] = useState(""),
    [restock, setRestock] = useState(true),
    [refundQuote, setRefundQuote] = useState<Awaited<
      ReturnType<PosApi["refundQuote"]>
    > | null>(null),
    [refundApproval, setRefundApproval] = useState(""),
    [refundKey, setRefundKey] = useState(uid);
  const [cashKind, setCashKind] = useState<"in" | "out">("out"),
    [cashAmount, setCashAmount] = useState(""),
    [counted, setCounted] = useState(""),
    [reconciliation, setReconciliation] = useState<Record<
      string,
      unknown
    > | null>(null);
  const scanner = useRef<HTMLInputElement>(null),
    searchInput = useRef<HTMLInputElement>(null),
    busyRef = useRef(false),
    quoteSequence = useRef(0);
  const draftKey = user ? user.organizationId + ":" + user.userId : "";
  const draft = useCallback(
    (override: Partial<PosDraft> = {}): PosDraft => ({
      terminalId: terminal,
      heldId,
      lines,
      coupon,
      redeemPoints,
      customerId: customer?.id ?? null,
      pending,
      pendingQuote: pending ? quote : null,
      ...override,
    }),
    [terminal, heldId, lines, coupon, redeemPoints, customer, pending, quote],
  );
  const perform = useCallback(async (work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      if (!navigator.onLine)
        throw new Error(
          "Offline. The basket is retained; reconnect before completing transactions.",
        );
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Operation failed");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    document.body.classList.add("pos-mode");
    const change = () => setOnline(navigator.onLine);
    window.addEventListener("online", change);
    window.addEventListener("offline", change);
    return () => {
      document.body.classList.remove("pos-mode");
      window.removeEventListener("online", change);
      window.removeEventListener("offline", change);
    };
  }, []);
  useEffect(() => {
    let live = true;
    setTerminalsLoading(true);
    setTerminalsFailed(false);
    void api
      .terminals()
      .then((items) => {
        if (live) setTerminals(items);
      })
      .catch((e) => { if (live) { setError(e.message); setTerminalsFailed(true); } })
      .finally(() => { if (live) setTerminalsLoading(false); });
    return () => {
      live = false;
    };
  }, [api]);
  useEffect(() => {
    let live = true;
    void readDraft(draftKey)
      .then((saved) => {
        if (!live) return;
        if (saved) {
          setTerminal(saved.terminalId);
          setHeldId(saved.heldId);
          setLines(saved.lines);
          setCoupon(saved.coupon);setRedeemPoints(saved.redeemPoints??'0');
          if (saved.customerId)
            setCustomer({
              id: saved.customerId,
              name: "Recovered member",
              points: "—",
            });
          setPending(saved.pending);
          setQuote(saved.pendingQuote);
          setNotice(
            saved.pending
              ? "A payment request needs outcome recovery. Do not start a second sale."
              : "Your saved basket has been recovered. Prices will be checked with the server.",
          );
        }
      })
      .catch((e) => setError(e.message))
      .finally(() => {
        if (live) setDraftReady(true);
      });
    return () => {
      live = false;
    };
  }, [draftKey]);
  useEffect(() => {
    if (draftReady)
      void writeDraft(draftKey, draft()).catch((e) => setError(e.message));
  }, [draft, draftReady, draftKey]);
  useEffect(() => {
    if (!terminal) return;
    let live = true;
    setShift(null);
    void api
      .currentShift(terminal)
      .then((value) => {
        if (live) setShift(value);
      })
      .catch((e) => setError(e.message));
    return () => {
      live = false;
    };
  }, [api, terminal]);
  useEffect(() => {
    if (!terminal) return;
    let live = true;
    const timer = setTimeout(() => {
      void api
        .search(terminal, search)
        .then((result) => {
          if (live) {
            setProducts(result.items);
            setNext(result.next);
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
  }, [api, terminal, search]);
  const basket = useCallback(() => {
    if (!shift || !terminal) throw new Error("Open a shift first");
    return {
      terminalId: terminal,
      shiftId: shift.id,
      heldId,
      customerId: customer?.id ?? null,
      coupon,
      redeemPoints,
      lines: lines.map((l) => ({
        productId: l.product.id,
        quantity: l.quantity,
        discountBps: l.discountBps,
      })),
    };
  }, [shift, terminal, heldId, customer, coupon, redeemPoints, lines]);
  useEffect(() => {
    if (pending) return;
    setQuote(null);
    setApproval("");
    if (!lines.length || !shift || !online) return;
    const seq = ++quoteSequence.current;
    const timer = setTimeout(() => {
      void api
        .quote(basket())
        .then((value) => {
          if (seq === quoteSequence.current) setQuote(value);
        })
        .catch((e) => {
          if (seq === quoteSequence.current) setError(e.message);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      quoteSequence.current++;
    };
  }, [api, basket, online, pending, quoteVersion, shift, lines.length]);
  useEffect(() => {
    if (!quote || pending) return;
    const timer = setTimeout(
      () => {
        setQuote(null);
        setNotice("Price quote expired. Recalculate before payment.");
      },
      Math.max(0, Date.parse(quote.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [quote, pending]);
  const closePanel = useCallback(() => {
    setPanel(null);
    setError("");
    requestAnimationFrame(() => scanner.current?.focus());
  }, []);
  useEffect(() => {
    if (!shift || panel || busy) return;
    const frame = requestAnimationFrame(() => {
      if (
        document.activeElement === document.body ||
        document.activeElement instanceof HTMLButtonElement
      )
        scanner.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [shift, panel, busy]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "F2") {
        event.preventDefault();
        scanner.current?.focus();
      }
      if (event.key === "F4") {
        event.preventDefault();
        searchInput.current?.focus();
      }
      if (event.key === "F9" && !panel && quote) {
        event.preventDefault();
        setCashReceived(tenderInput(quote.total));
        setPanel("pay");
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [panel, quote]);
  const add = useCallback(
    (product: PosProduct, quantity = "1") => {
      if (pending || !shift) return;
      if (product.unit === "kg" && quantity === "1") {
        setWeighted(product);
        setWeight("");
        setPanel("weight");
        return;
      }
      setLines((current) => {
        const exists = current.find((l) => l.product.id === product.id);
        if (exists)
          return current.map((l) =>
            l.product.id === product.id
              ? {
                  ...l,
                  quantity: (Number(l.quantity) + Number(quantity)).toFixed(
                    product.unit === "kg" ? 3 : 0,
                  ),
                }
              : l,
          );
        return [...current, { product, quantity, discountBps: 0 }];
      });
      setSelected(product.id);
    },
    [pending, shift],
  );
  async function scan(event: FormEvent) {
    event.preventDefault();
    if (!barcode.trim()) return;
    await perform(async () => {
      const result = await api.lookup(terminal, barcode.trim());
      const product = result.items[0];
      if (!product) {
        setUnknownBarcode(barcode.trim());
        setQuickSku(`BAR-${barcode.trim().slice(-8)}`);
        setQuickName("");
        setPanel("quick-add");
        setBarcode("");
        return;
      }
      add(product);
      setBarcode("");
    });
  }
  async function quickAddProduct(event: FormEvent) {
    event.preventDefault();
    await perform(async () => {
      if (!activeTerminal?.branchId) throw new Error("Select an active terminal first");
      const result = await api.createProduct({ sku: quickSku.trim(), name: quickName.trim(), unit: "each", plu: null, categoryId: null, barcodes: [unknownBarcode] });
      setPanel(null);
      setNotice(`Product ${String(result.id ?? quickSku)} created. Configure price and opening stock in Administration before selling.`);
      setUnknownBarcode("");
      setQuickSku("");
      setQuickName("");
    });
  }
  function updateLine(id: string, patch: Partial<Line>) {
    if (pending) return;
    setLines((current) =>
      current.map((l) => (l.product.id === id ? { ...l, ...patch } : l)),
    );
  }
  const clear = useCallback(() => {
    setHeldId(null);
    setLines([]);
    setCoupon("");setRedeemPoints('0');
    setCustomer(null);
    setRedeemPoints("0");
    setQuote(null);
    setApproval("");
    setPending(null);
    setSplit([]);
    setCashReceived("");
  }, []);
  async function submitPayment() {
    await perform(async () => {
      if (!quote && !pending)
        throw new Error("Wait for an authoritative price quote");
      let request = pending;
      if (!request) {
        if (!quote) throw new Error("Quote unavailable");
        const tenders = split.length
          ? split
          : [{ method: "cash" as const, amount: cashReceived }];
        for (const tender of tenders) {
          if (tender.method !== "cash") {
            const attempt = await api.attempt(
              quote.id,
              tender.method,
              tender.amount,
              uid(),
            );
            setPaymentMessage(attempt.message);
            throw new Error(attempt.message);
          }
        }
        request = {
          quoteId: quote.id,
          tenders,
          ...(approval ? { approvalId: approval } : {}),
          idempotencyKey: uid(),
        };
        setPending(request);
        await writeDraft(
          draftKey,
          draft({ pending: request, pendingQuote: quote }),
        );
      }
      const result = await api.checkout(request);
      setReceipt(result);
      setPanel("receipt");
      setNotice("Sale committed. Receipt " + result.receiptNumber);
      clear();
      await writeDraft(
        draftKey,
        draft({
          heldId: null,
          lines: [],
          coupon: "",
          customerId: null,
          pending: null,
          pendingQuote: null,
        }),
      );
    });
  }
  async function recover() {
    await perform(async () => {
      if (!pending) return;
      const result = await api.recover(pending.idempotencyKey);
      if (result.status === "committed") {
        setReceipt(parsePosReceipt(result.receipt));
        clear();
        setPanel("receipt");
        await writeDraft(
          draftKey,
          draft({
            heldId: null,
            lines: [],
            coupon: "",
            customerId: null,
            pending: null,
            pendingQuote: null,
          }),
        );
      } else if (result.status === "canceled") {
        setPending(null);
        setQuote(null);
        setQuoteVersion((v) => v + 1);
        await writeDraft(
          draftKey,
          draft({ pending: null, pendingQuote: null }),
        );
        setNotice(
          "The previous request is canceled. Your basket is retained and can be corrected.",
        );
      } else throw new Error("Unknown reconciliation response");
    });
  }
  const activeTerminal = terminals.find((t) => t.id === terminal);
  const visibleProducts = products.filter(
    (p) => category === "all" || p.unit === "kg",
  );
  if (!user?.permissions.includes("pos.sales.create"))
    return (
      <section role="alert">
        <h2>Checkout access denied</h2>
        <p>Your current branch role does not permit checkout.</p>
      </section>
    );
  return (
    <div className="checkout-app">
      <header className="checkout-header">
        <div className="pos-brand">
          <span className="brand-mark">
            R<span>c</span>
          </span>
          <div>
            <strong>
              RETAILCORE<span> ENTERPRISE</span>
            </strong>
            <small>CHECKOUT WORKSPACE</small>
          </div>
        </div>
        <div className="terminal-heading">
          <span>{activeTerminal?.branch ?? "Choose a branch terminal"}</span>
          <b>{activeTerminal?.code ?? "No till selected"}</b>
        </div>
        <div
          className={
            "connection " +
            (online && backendState === "ready" ? "connected" : "disconnected")
          }
        >
          <i />
          {online
            ? backendState === "ready"
              ? "Online · API ready"
              : backendState === "checking"
                ? "Checking API…"
                : "API unavailable · basket retained"
            : "Offline · payments blocked"}
        </div>
        <a className="cashier-badge" href="/sessions">
          <span>{user.displayName.slice(0, 2).toUpperCase()}</span>
          <div>
            {user.displayName}
            <small>{shift ? "Shift open" : "No active shift"}</small>
          </div>
        </a>
      </header>
      <div className="pos-topbar">
        {sharedDashboards && <a className="font-semibold text-emerald-800 underline" href="/">Dashboards</a>}
        <div className="terminal-picker">
          <label htmlFor="terminal-choice">TERMINAL</label>
          <select
            id="terminal-choice"
            value={terminal}
            disabled={!!pending || lines.length > 0 || !!shift}
            onChange={(e) => setTerminal(e.target.value)}
          >
            <option value="">Select terminal</option>
            {terminals.map((t) => (
              <option key={t.id} value={t.id}>
                {t.branch} / {t.code}
              </option>
            ))}
          </select>
        </div>
        <div className="shift-state">
          <i />
          {shift
            ? "OPEN SHIFT " + shift.id.slice(0, 8).toUpperCase()
            : "Open your till to begin"}
        </div>
        <div className="top-actions">
          <a href="/approvals" target="_blank" rel="noreferrer">
            Supervisor approvals ↗
          </a>
          <a href="/step-up">Verify privileges</a>
          <button onClick={() => setPanel("hardware")}>Hardware</button>
          <button
            disabled={!shift || busy}
            onClick={() =>
              void perform(async () => {
                if (shift) {
                  setReconciliation(await api.reconciliation(shift.id));
                  setPanel("close");
                }
              })
            }
          >
            Close shift
          </button>
        </div>
      </div>
      {error && (
        <div role="alert" className="pos-alert">
          <b>Action not completed.</b> {error}
        </div>
      )}
      {notice && (
        <div className="pos-notice" role="status">
          {notice}
          <button
            aria-label="Dismiss notification"
            onClick={() => setNotice("")}
          >
            ×
          </button>
        </div>
      )}
      {pending && (
        <div className="pending-banner">
          <b>Payment outcome requires confirmation</b>
          <span>Keep this basket. Retry uses the same transaction key.</span>
          <button disabled={busy} onClick={() => void recover()}>
            Check outcome / safely cancel
          </button>
        </div>
      )}
      {!terminal && (
        <div className="onboarding">
          <h2>Your checkout, ready for the day.</h2>
          <p>
            Select an authorized terminal. Products and prices load from your
            branch; no sample catalog is loaded.
          </p>
          {terminalsLoading && <p role="status">Loading authorized terminals…</p>}
          {!terminalsLoading && !terminalsFailed && !terminals.length && (
            <p>
              No terminals are available. An administrator must configure the
              branch, terminal and cashier role.
            </p>
          )}
        </div>
      )}
      {terminal && !shift && (
        <form
          className="shift-opening"
          onSubmit={(e) => {
            e.preventDefault();
            void perform(async () => {
              const result = await api.openShift(terminal, opening, uid());
              setShift(result);
              setNotice("Opening float recorded. You can begin checkout.");
            });
          }}
        >
          <div>
            <small>START YOUR DAY</small>
            <h2>Open cash drawer shift</h2>
            <p>Count your opening float before accepting the first sale.</p>
          </div>
          <Field
            label="Opening float · LKR"
            value={opening}
            set={setOpening}
            type="number"
          />
          <button className="primary-button" disabled={busy || !online}>
            {busy ? "Opening…" : "Open shift →"}
          </button>
        </form>
      )}
      {terminal && (
        <div className="checkout-grid">
          <section className="catalog-pane">
            <div className="section-heading">
              <div>
                <span className="eyebrow">CATALOG</span>
                <h2>Find an item</h2>
              </div>
              <span className="sku-count">
                {products.length}
                {next ? "+" : ""} results
              </span>
            </div>
            <form className="scanner" onSubmit={(e) => void scan(e)}>
              <span className="barcode-symbol">▥</span>
              <input
                aria-label="Barcode or PLU"
                placeholder="Scan barcode or enter PLU"
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                ref={scanner}
                autoComplete="off"
                disabled={!shift || busy || !!pending}
              />
              <kbd>F2</kbd>
              <button disabled={!shift || busy || !!pending}>Add</button>
            </form>
            <div className="search-field">
              <span>⌕</span>
              <input
                aria-label="Search products"
                placeholder="Search by product name or SKU…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                ref={searchInput}
              />
              <kbd>F4</kbd>
            </div>
            <div className="category-tabs">
              <button
                className={category === "all" ? "active" : ""}
                onClick={() => setCategory("all")}
              >
                All products
              </button>
              <button
                className={category === "weighted" ? "active" : ""}
                onClick={() => setCategory("weighted")}
              >
                Weighed goods
              </button>
              <span>Live branch prices</span>
            </div>
            <div className="product-grid">
              {visibleProducts.map((product) => (
                <button
                  className={
                    "product-card " +
                    (product.unit === "kg" ? "weighted-card" : "")
                  }
                  key={product.id}
                  disabled={!shift || busy || !!pending}
                  onClick={() => add(product)}
                >
                  <div className="product-top">
                    <span className="product-glyph">
                      {product.unit === "kg" ? "◒" : "▤"}
                    </span>
                    <small>{product.unit === "kg" ? "WEIGHED" : "EACH"}</small>
                  </div>
                  <h3>{product.name}</h3>
                  <span className="product-sku">
                    {product.sku}
                    {product.plu ? " · PLU " + product.plu : ""}
                  </span>
                  <div className="product-bottom">
                    <strong>
                      {money(product.price)}
                      <small>/{product.unit}</small>
                    </strong>
                    <span className="add-glyph">+</span>
                  </div>
                  <div className="stock-label">
                    {product.stock} {product.unit} available
                  </div>
                </button>
              ))}
            </div>
            {!visibleProducts.length && (
              <div className="empty-catalog">
                <span>⌕</span>
                <h3>
                  {search
                    ? "No matching products"
                    : "Your branch catalog is empty"}
                </h3>
                <p>
                  {search
                    ? "Try a different name, SKU or PLU."
                    : "Configure products, branch prices and opening stock to begin."}
                </p>
              </div>
            )}
            {next && (
              <button
                className="load-more"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const result = await api.search(terminal, search, next);
                    setProducts((current) => [...current, ...result.items]);
                    setNext(result.next);
                  })
                }
              >
                Load more products
              </button>
            )}
            <div className="catalog-footer">
              <span>Prices and tax are calculated by the server.</span>
              <span>Keyboard scanner ready · F2 to focus</span>
            </div>
          </section>
          <section className="basket-pane">
            <div className="basket-heading">
              <div>
                <span className="eyebrow">CURRENT SALE</span>
                <h2>
                  Shopping basket <span>{lines.length}</span>
                </h2>
              </div>
              <button
                className="text-button"
                disabled={!lines.length || !!pending || busy}
                onClick={() => {
                  setNotice(
                    "Basket kept locally until you explicitly finish or hold it.",
                  );
                  setPanel("held");
                  void perform(async () => setHeld(await api.held()));
                }}
              >
                Hold / resume
              </button>
            </div>
            <button
              className="customer-strip"
              disabled={!!pending}
              onClick={() => setPanel("customer")}
            >
              <span className="customer-icon">♙</span>
              <div>
                <b>{customer?.name ?? "Walk-in customer"}</b>
                <small>
                  {customer
                    ? "Member · " + customer.points + " points"
                    : "Add customer or loyalty member"}
                </small>
              </div>
              <span>＋</span>
            </button>
            <div className="basket-columns">
              <span>ITEM / QUANTITY</span>
              <span>UNIT PRICE</span>
            </div>
            <div className="basket-lines">
              {lines.map((line, index) => (
                <div
                  className={
                    "basket-line " +
                    (selected === line.product.id ? "selected" : "")
                  }
                  key={line.product.id}
                  onClick={() => setSelected(line.product.id)}
                >
                  <span className="line-index">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <div className="line-info">
                    <b>{line.product.name}</b>
                    <small>
                      {line.product.sku} ·{" "}
                      {line.product.unit === "kg"
                        ? "Weighted item"
                        : "Unit item"}
                    </small>
                    <div className="line-controls">
                      <button
                        aria-label={"Decrease " + line.product.name}
                        disabled={!!pending}
                        onClick={() => {
                          const q =
                            Number(line.quantity) -
                            (line.product.unit === "kg" ? 0.1 : 1);
                          if (q > 0)
                            updateLine(line.product.id, {
                              quantity: q.toFixed(
                                line.product.unit === "kg" ? 3 : 0,
                              ),
                            });
                        }}
                      >
                        −
                      </button>
                      <input
                        aria-label={"Quantity for " + line.product.name}
                        value={line.quantity}
                        onChange={(e) =>
                          updateLine(line.product.id, {
                            quantity: e.target.value,
                          })
                        }
                        inputMode="decimal"
                        disabled={!!pending}
                      />
                      <button
                        aria-label={"Increase " + line.product.name}
                        disabled={!!pending}
                        onClick={() =>
                          updateLine(line.product.id, {
                            quantity: (
                              Number(line.quantity) +
                              (line.product.unit === "kg" ? 0.1 : 1)
                            ).toFixed(line.product.unit === "kg" ? 3 : 0),
                          })
                        }
                      >
                        +
                      </button>
                      <label>
                        Disc %
                        <input
                          aria-label={"Discount for " + line.product.name}
                          value={line.discountBps / 100}
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          disabled={!!pending}
                          onChange={(e) =>
                            updateLine(line.product.id, {
                              discountBps: Math.round(
                                Number(e.target.value) * 100,
                              ),
                            })
                          }
                        />
                      </label>
                    </div>
                  </div>
                  <div className="line-price">
                    <strong>
                      {money(
                        quote?.lines.find(
                          (priced) => priced.productId === line.product.id,
                        )?.price ?? line.product.price,
                      )}
                    </strong>
                    <small>per {line.product.unit}</small>
                    <button
                      className="remove-line"
                      disabled={!!pending}
                      aria-label={"Remove " + line.product.name}
                      onClick={() =>
                        setLines((current) =>
                          current.filter(
                            (l) => l.product.id !== line.product.id,
                          ),
                        )
                      }
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
              {!lines.length && (
                <div className="empty-basket">
                  <span>▤</span>
                  <h3>Ready for the first item</h3>
                  <p>
                    Scan a barcode or choose a product.
                    <br />
                    Your basket is saved on this workstation.
                  </p>
                </div>
              )}
            </div>
            <div className="basket-summary">
              <label className="coupon-field">
                Redeem member points
                <input
                  aria-label="Redeem loyalty points"
                  value={redeemPoints}
                  disabled={!!pending || !customer}
                  inputMode="numeric"
                  onChange={(e) => setRedeemPoints(e.target.value)}
                />
              </label>
              <label className="coupon-field">
                COUPON
                <input
                  placeholder="Enter coupon code"
                  value={coupon}
                  onChange={(e) => setCoupon(e.target.value)}
                  disabled={!!pending}
                />
                <button
                  disabled={!lines.length || !!pending}
                  onClick={() => setQuoteVersion((v) => v + 1)}
                >
                  Apply
                </button>
              </label>
              <div>
                <span>Subtotal</span>
                <span>{quote ? money(quote.subtotal) : "—"}</span>
              </div>
              <div className="discount-total">
                <span>Discounts & promotions</span>
                <span>{quote ? "− " + money(quote.discount) : "—"}</span>
              </div>
              <div>
                <span>
                  Tax <small>(included where configured)</small>
                </span>
                <span>{quote ? money(quote.tax) : "—"}</span>
              </div>
              <div className="grand-total">
                <span>
                  Total due<small>LKR · server confirmed</small>
                </span>
                <strong>{quote ? format(quote.total) : "—"}</strong>
              </div>
              <button
                className="pay-button"
                disabled={!shift || !quote || busy || !online}
                onClick={() => {
                  setCashReceived(quote ? tenderInput(quote.total) : "");
                  setSplit([]);
                  setPaymentMessage("");
                  setPanel("pay");
                }}
              >
                <span>
                  Take payment <small>F9</small>
                </span>
                <span>→</span>
              </button>
              <div className="basket-tools">
                <button
                  disabled={
                    !user.permissions.includes("pos.refunds.create") ||
                    busy ||
                    !!pending
                  }
                  onClick={() => {
                    setReason("");
                    setRefundQuote(null);
                    setRefundApproval("");
                    setRefundKey(uid());
                    setPanel("refund");
                  }}
                >
                  Refund / exchange
                </button>
                <button
                  disabled={
                    !shift ||
                    !user.permissions.includes("pos.voids.create") ||
                    busy
                  }
                  onClick={() => {
                    setReason("");
                    setPanel("cash");
                  }}
                >
                  Cash in / out
                </button>
                <button
                  onClick={() => {
                    setPanel("receipt");
                    setReceipt(null);
                  }}
                >
                  Reprint
                </button>
              </div>
            </div>
          </section>
        </div>
      )}
      <footer className="pos-bottom">
        <span>
          RETAILCORE ENTERPRISE <b>●</b> LKR settlement
        </span>
        <span>
          {pending
            ? "Payment outcome unresolved"
            : shift
              ? "Till ready"
              : "Awaiting shift"}{" "}
          · No offline payment acceptance
        </span>
        <a href="/status">Service & sync status ↗</a>
      </footer>
      {panel && (
        <Dialog
          title={
            {
              pay: "Take payment",
              weight: "Weighed goods",
              customer: "Customer & loyalty",
              held: "Hold & resume sale",
              refund: "Refund & exchange",
              cash: "Cash drawer movement",
              close: "Close & reconcile shift",
              receipt: "Receipt",
              hardware: "Hardware & connection status",
              "quick-add": "Add product from barcode",
            }[panel]
          }
          close={() => {
            if (!busy) closePanel();
          }}
        >
          {error && (
            <p role="alert" className="dialog-error">
              {error}
            </p>
          )}
          {panel === "quick-add" && (
            <form onSubmit={(event) => void quickAddProduct(event)}>
              <p>
                Barcode <b>{unknownBarcode}</b> was not found in this branch.
              </p>
              {!user?.permissions.includes("settings.manage") ? (
                <p role="alert" className="dialog-error">
                  An administrator must create this product in the catalog. Your
                  cashier account cannot add products from checkout.
                </p>
              ) : (
                <>
                  <Field label="Barcode" value={unknownBarcode} set={setUnknownBarcode} />
                  <Field label="SKU" value={quickSku} set={setQuickSku} />
                  <Field label="Product name" value={quickName} set={setQuickName} />
                  <p className="muted">
                    After saving, configure a branch price and receive stock in
                    Administration before selling this item.
                  </p>
                  <button className="primary-button" disabled={busy}>
                    Save product
                  </button>
                </>
              )}
            </form>
          )}
          {panel === "weight" && weighted && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const product = weighted;
                if (!/^\d+(\.\d{1,3})?$/.test(weight) || Number(weight) <= 0) {
                  setError("Enter a positive weight to three decimal places");
                  return;
                }
                setLines((current) => {
                  const old = current.find((l) => l.product.id === product.id);
                  return old
                    ? current.map((l) =>
                        l.product.id === product.id
                          ? {
                              ...l,
                              quantity: (
                                Number(l.quantity) + Number(weight)
                              ).toFixed(3),
                            }
                          : l,
                      )
                    : [
                        ...current,
                        { product, quantity: weight, discountBps: 0 },
                      ];
                });
                closePanel();
              }}
            >
              <p>
                {weighted.name} · {money(weighted.price)}/kg
              </p>
              <Field
                label="Net weight · kg"
                value={weight}
                set={setWeight}
                type="number"
              />
              <p className="muted">
                Enter the stable reading from your approved scale. No browser
                scale is paired.
              </p>
              <button className="primary-button">Add weighed item</button>
            </form>
          )}
          {panel === "pay" && (
            <>
              <div className="payment-total">
                <span>AMOUNT DUE</span>
                <strong>{money(quote?.total ?? "0")}</strong>
                <small>
                  Quote valid until{" "}
                  {quote ? new Date(quote.expiresAt).toLocaleTimeString() : "—"}
                </small>
              </div>
              <div className="payment-methods">
                <button className="active" onClick={() => setSplit([])}>
                  Cash
                </button>
                <button
                  onClick={() => {
                    setSplit([
                      {
                        method: "card",
                        amount: tenderInput(quote?.total ?? "0"),
                      },
                    ]);
                    setPaymentMessage(
                      "Card acquiring is not configured. No payment will be simulated.",
                    );
                  }}
                >
                  Card <small>Unavailable</small>
                </button>
                <button
                  onClick={() => {
                    setSplit([
                      {
                        method: "qr",
                        amount: tenderInput(quote?.total ?? "0"),
                      },
                    ]);
                    setPaymentMessage(
                      "QR acquiring is not configured. No payment will be simulated.",
                    );
                  }}
                >
                  QR <small>Unavailable</small>
                </button>
              </div>
              {!split.length ? (
                <Field
                  label="Cash received · LKR"
                  value={cashReceived}
                  set={setCashReceived}
                  type="number"
                />
              ) : (
                split.map((t, i) => (
                  <div className="split-row" key={i}>
                    <select
                      aria-label={"Tender method " + (i + 1)}
                      value={t.method}
                      disabled={!!pending}
                      onChange={(e) =>
                        setSplit((current) =>
                          current.map((row, n) =>
                            n === i
                              ? {
                                  ...row,
                                  method: e.target.value as
                                    "cash" | "card" | "qr",
                                }
                              : row,
                          ),
                        )
                      }
                    >
                      <option value="cash">Cash</option>
                      <option value="card">Card · unavailable</option>
                      <option value="qr">QR · unavailable</option>
                    </select>
                    <input
                      aria-label={"Tender amount " + (i + 1)}
                      value={t.amount}
                      disabled={!!pending}
                      inputMode="decimal"
                      onChange={(e) =>
                        setSplit((current) =>
                          current.map((row, n) =>
                            n === i ? { ...row, amount: e.target.value } : row,
                          ),
                        )
                      }
                    />
                  </div>
                ))
              )}
              <button
                className="text-button"
                disabled={!!pending}
                onClick={() =>
                  setSplit((current) =>
                    current.length
                      ? [...current, { method: "cash", amount: "0.00" }]
                      : [
                          { method: "cash", amount: cashReceived },
                          { method: "cash", amount: "0.00" },
                        ],
                  )
                }
              >
                ＋ Split tender
              </button>
              {paymentMessage && (
                <p className="unavailable-payment" role="status">
                  {paymentMessage}
                </p>
              )}
              {quote?.approvalRequired && (
                <div className="approval-box">
                  <b>Supervisor approval required for the manual discount</b>
                  <button
                    disabled={busy || !!pending}
                    onClick={() =>
                      void perform(async () => {
                        const result = await api.approval(quote.id, "discount");
                        setApproval(String(result.id));
                        setNotice(
                          "Ask another authorized supervisor to approve request " +
                            String(result.id),
                        );
                      })
                    }
                  >
                    Request supervisor
                  </button>
                  <Field
                    label="Approval ID"
                    value={approval}
                    set={setApproval}
                    required={false}
                  />
                </div>
              )}
              <p className="muted">
                Change and split tender balance are validated by the server.
                Retry keeps the same transaction key.
              </p>
              <div className="dialog-actions">
                <button
                  className="secondary-button"
                  disabled={busy}
                  onClick={closePanel}
                >
                  Back to basket
                </button>
                <button
                  className="primary-button"
                  disabled={busy || !online}
                  onClick={() => void submitPayment()}
                >
                  {busy
                    ? "Committing…"
                    : pending
                      ? "Retry original transaction"
                      : "Complete sale"}
                </button>
              </div>
              {pending && (
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => void recover()}
                >
                  Check outcome / cancel unresolved request safely
                </button>
              )}
            </>
          )}
          {panel === "customer" && (
            <>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(async () =>
                    setCustomers(await api.customers(terminal, customerQuery)),
                  );
                }}
              >
                <Field
                  label="Member number, name or phone"
                  value={customerQuery}
                  set={setCustomerQuery}
                />
                <button className="primary-button" disabled={busy}>
                  Find customer
                </button>
              </form>
              <div className="choice-list">
                {customers.map((c) => (
                  <button
                    key={c.id}
                    onClick={() => {
                      setCustomer(c);
                      closePanel();
                    }}
                  >
                    <b>{c.name}</b>
                    <span>
                      {c.memberCode} · {c.points} points
                    </span>
                  </button>
                ))}
              </div>
              <button
                className="text-button"
                onClick={() => {
                  setCustomer(null);
                  closePanel();
                }}
              >
                Continue as walk-in
              </button>
            </>
          )}
          {panel === "held" && (
            <>
              <p>
                Held baskets are stored on the server. Prices are recalculated
                when resumed.
              </p>
              <Field
                label="Hold reference"
                value={holdLabel}
                set={setHoldLabel}
              />
              <button
                className="primary-button"
                disabled={!lines.length || busy || !!pending}
                onClick={() =>
                  void perform(async () => {
                    await api.hold(basket(), holdLabel || "Held sale", uid());
                    clear();
                    setHeld(await api.held());
                    setNotice("Basket held on the server.");
                  })
                }
              >
                Hold current basket
              </button>
              <div className="choice-list">
                {held.map((h) => (
                  <button
                    key={h.id}
                    disabled={lines.length > 0 || busy}
                    onClick={() =>
                      void perform(async () => {
                        const saved = await api.resume(
                          h.id,
                          terminal,
                          shift?.id ?? "",
                        );
                        if (
                          saved.terminalId !== terminal ||
                          saved.shiftId !== shift?.id
                        )
                          throw new Error(
                            "Resume this basket on its original open shift",
                          );
                        const restored: Line[] = [];
                        for (const line of saved.lines) {
                          const item = await api
                            .lookup(terminal, line.productId)
                            .catch(() => null);
                          let product = item?.items[0];
                          if (!product) {
                            const page = await api.search(terminal, "");
                            product = page.items.find(
                              (p) => p.id === line.productId,
                            );
                          }
                          if (!product)
                            throw new Error(
                              "A held product is unavailable. Request support; the server basket is retained.",
                            );
                          restored.push({
                            product,
                            quantity: line.quantity,
                            discountBps: line.discountBps,
                          });
                        }
                        await writeDraft(
                          draftKey,
                          draft({
                            heldId: h.id,
                            lines: restored,
                            coupon: saved.coupon,
                            customerId: saved.customerId,
                          }),
                        );
                        setHeldId(h.id);
                        setLines(restored);
                        setCoupon(saved.coupon);
                        setCustomer(
                          saved.customerId
                            ? {
                                id: saved.customerId,
                                name: "Member attached",
                                points: "—",
                              }
                            : null,
                        );
                        closePanel();
                      })
                    }
                  >
                    <b>{h.label}</b>
                    <span>{new Date(h.createdAt).toLocaleString()}</span>
                  </button>
                ))}
              </div>
              {!!lines.length && (
                <p className="muted">
                  Hold or finish the current basket before resuming another.
                </p>
              )}
            </>
          )}
          {panel === "receipt" && (
            <>
              {!receipt ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void perform(async () =>
                      setReceipt(await api.reprint(reference)),
                    );
                  }}
                >
                  <Field
                    label="Receipt number or sale ID"
                    value={reference}
                    set={setReference}
                  />
                  <button className="primary-button" disabled={busy}>
                    Find receipt
                  </button>
                </form>
              ) : (
                <>
                  <article className="receipt-print">
                    <h3>{receipt.organizationName}</h3>
                    <p>
                      {receipt.branchName} · {receipt.terminalCode}
                    </p>
                    <p>Sales receipt · LKR</p>
                    <b>{receipt.receiptNumber}</b>
                    <p>{new Date(receipt.createdAt).toLocaleString()}</p>
                    <hr />
                    {receipt.lines.map((line) => (
                      <div key={line.id}>
                        <span>
                          {line.name}
                          <small>
                            {line.quantity} {line.unit}
                          </small>
                        </span>
                        <b>{format(line.total)}</b>
                      </div>
                    ))}
                    <hr />
                    <div>
                      <span>Discount</span>
                      <b>{format(receipt.discount)}</b>
                    </div>
                    <div>
                      <span>Tax</span>
                      <b>{format(receipt.tax)}</b>
                    </div>
                    <div className="receipt-total">
                      <span>TOTAL</span>
                      <b>{format(receipt.total)}</b>
                    </div>
                    {receipt.tenders.map((t, i) => (
                      <div key={i}>
                        <span>{t.method.toUpperCase()}</span>
                        <b>{format(t.amount)}</b>
                      </div>
                    ))}
                    <div>
                      <span>Change</span>
                      <b>{format(receipt.change)}</b>
                    </div>
                    <p>Sale ID: {receipt.id}</p>
                    <p>Thank you for shopping with us.</p>
                  </article>
                  <div className="dialog-actions">
                    <button className="secondary-button" onClick={closePanel}>
                      New sale
                    </button>
                    <button
                      className="primary-button"
                      disabled={busy}
                      onClick={() =>
                        void perform(async () => {
                          await api.reprint(receipt.id);
                          window.print();
                        })
                      }
                    >
                      Print receipt
                    </button>
                    {bridgeStatus?.printer.available && (
                      <button
                        className="primary-button"
                        disabled={busy}
                        onClick={() =>
                          void perform(async () => {
                            await api.reprint(receipt.id);
                            if (printJob.current?.receiptId !== receipt.id)
                              printJob.current = {
                                receiptId: receipt.id,
                                jobId: uid(),
                              };
                            const result = await bridge.print(
                              printJob.current.jobId,
                              [
                                receipt.organizationName,
                                receipt.receiptNumber,
                                ...receipt.lines.map(
                                  (line) =>
                                    line.name +
                                    " " +
                                    line.quantity +
                                    " " +
                                    line.unit +
                                    " " +
                                    format(line.total),
                                ),
                                "TOTAL LKR " + format(receipt.total),
                                "CHANGE " + format(receipt.change),
                              ],
                            );
                            setBridgeMessage(result.message);
                          })
                        }
                      >
                        Submit to local printer
                      </button>
                    )}
                  </div>
                  {bridgeMessage && (
                    <p role="status" className="muted">
                      {bridgeMessage}
                    </p>
                  )}
                  <p className="muted">
                    Browser printing opens the installed printer driver dialog.
                    Reprinting creates no sale or stock movement.
                  </p>
                </>
              )}
            </>
          )}
          {panel === "refund" && (
            <>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(async () => {
                    setOriginal(await api.receipt(reference));
                    setReturnQuantities({});
                    setRefundQuote(null);
                  });
                }}
              >
                <Field
                  label="Original receipt / sale ID"
                  value={reference}
                  set={setReference}
                />
                <button className="secondary-button" disabled={busy}>
                  Load original sale
                </button>
              </form>
              {original && (
                <>
                  <div className="choice-list">
                    {original.lines.map((l) => (
                      <label className="return-line" key={l.id}>
                        <span>
                          {l.name}
                          <small>
                            Sold {l.quantity} · returned {l.returnedQuantity}
                          </small>
                        </span>
                        <input
                          aria-label={"Return quantity for " + l.name}
                          value={returnQuantities[l.id] ?? "0"}
                          inputMode="decimal"
                          onChange={(e) => {
                            setReturnQuantities((current) => ({
                              ...current,
                              [l.id]: e.target.value,
                            }));
                            setRefundQuote(null);
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  <Field
                    label="Return reason"
                    value={reason}
                    set={(v) => {
                      setReason(v);
                      setRefundQuote(null);
                    }}
                  />
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={restock}
                      onChange={(e) => {
                        setRestock(e.target.checked);
                        setRefundQuote(null);
                      }}
                    />
                    Restock resellable items
                  </label>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        if (!shift) throw new Error("Open shift required");
                        setRefundQuote(
                          await api.refundQuote({
                            saleId: original.id,
                            terminalId: terminal,
                            shiftId: shift.id,
                            items: Object.entries(returnQuantities)
                              .filter(([, q]) => Number(q) > 0)
                              .map(([lineId, quantity]) => ({
                                lineId,
                                quantity,
                              })),
                            reason,
                            restock,
                          }),
                        );
                        setRefundApproval("");
                        setRefundKey(uid());
                      })
                    }
                  >
                    Validate refundable quantities
                  </button>
                  {refundQuote && (
                    <div className="approval-box">
                      <b>Cash refund: {money(refundQuote.amount)}</b>
                      {refundQuote.approvalRequired && (
                        <>
                          <button
                            disabled={busy}
                            onClick={() =>
                              void perform(async () => {
                                const result = await api.approval(
                                  refundQuote.id,
                                  "refund",
                                );
                                setRefundApproval(String(result.id));
                              })
                            }
                          >
                            Request a different supervisor
                          </button>
                          <Field
                            label="Return approval ID"
                            value={refundApproval}
                            set={setRefundApproval}
                          />
                        </>
                      )}
                      <button
                        className="primary-button"
                        disabled={busy}
                        onClick={() =>
                          void perform(async () => {
                            const result = await api.refund(
                              refundQuote.id,
                              refundApproval || undefined,
                              refundKey,
                            );
                            setNotice(
                              "Refund committed: " +
                                String(result.receiptNumber) +
                                " · " +
                                money(String(result.amount)),
                            );
                            setOriginal(null);
                            setRefundQuote(null);
                            closePanel();
                          })
                        }
                      >
                        Commit cash refund
                      </button>
                    </div>
                  )}
                  <p className="muted">
                    Exchange workflow: complete the approved return, then scan
                    replacement items as a new sale. Both documents remain
                    separate; original card/QR tenders cannot be refunded as
                    cash.
                  </p>
                </>
              )}
            </>
          )}
          {panel === "cash" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void perform(async () => {
                  if (!shift) throw new Error("Open shift required");
                  await api.cash(shift.id, cashKind, cashAmount, reason, uid());
                  setNotice("Cash movement recorded.");
                  closePanel();
                });
              }}
            >
              <label className="pos-field">
                Movement
                <select
                  value={cashKind}
                  onChange={(e) => setCashKind(e.target.value as "in" | "out")}
                >
                  <option value="out">Cash out</option>
                  <option value="in">Cash in</option>
                </select>
              </label>
              <Field
                label="Amount · LKR"
                value={cashAmount}
                set={setCashAmount}
                type="number"
              />
              <Field
                label="Reason / reference"
                value={reason}
                set={setReason}
              />
              <p className="muted">
                Requires supervisor permission and recent MFA step-up. The
                drawer balance is validated on the server.
              </p>
              <button className="primary-button" disabled={busy}>
                Record movement
              </button>
            </form>
          )}
          {panel === "close" && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void perform(async () => {
                  if (!shift) throw new Error("No open shift");
                  const result = await api.closeShift(
                    shift.id,
                    counted,
                    reason,
                    uid(),
                  );
                  setReconciliation(result);
                  setShift(null);
                  setNotice(
                    "Shift closed. Expected " +
                      money(String(result.expectedCash)) +
                      " · variance " +
                      money(String(result.variance)),
                  );
                  closePanel();
                });
              }}
            >
              {reconciliation && (
                <div className="reconciliation">
                  <span>
                    Opening float{" "}
                    <b>{money(String(reconciliation.openingFloat ?? "0"))}</b>
                  </span>
                  <span>
                    Cash sales{" "}
                    <b>{money(String(reconciliation.sales ?? "0"))}</b>
                  </span>
                  <span>
                    Cash refunds{" "}
                    <b>{money(String(reconciliation.refunds ?? "0"))}</b>
                  </span>
                  <span>
                    Expected drawer{" "}
                    <b>{money(String(reconciliation.expectedCash ?? "0"))}</b>
                  </span>
                </div>
              )}
              <Field
                label="Counted cash · LKR"
                value={counted}
                set={setCounted}
                type="number"
              />
              <Field
                label="Closing note / variance explanation"
                value={reason}
                set={setReason}
              />
              <button
                className="primary-button"
                disabled={busy || !!pending || lines.length > 0}
              >
                Close and record reconciliation
              </button>
              <p className="muted">
                Finish or hold the current basket first. Closing is permanent
                and retains the variance.
              </p>
            </form>
          )}
          {panel === "hardware" && (
            <div className="hardware-list">
              {import.meta.env.VITE_ENABLE_LOCAL_BRIDGE === "true" ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void perform(async () => {
                      const status = await bridge.status();
                      setBridgeStatus(status);
                      setBridgeMessage(
                        "Local bridge paired for this page only. Printer " +
                          (status.printer.available
                            ? "configured"
                            : "unavailable") +
                          ".",
                      );
                    });
                  }}
                >
                  <Field
                    label="Local bridge pairing token"
                    type="password"
                    value={bridgeToken}
                    set={setBridgeToken}
                  />
                  <button className="secondary-button" disabled={busy}>
                    Check local bridge
                  </button>
                  <p className="muted">
                    Token remains in memory. Verify device configuration with
                    your administrator.
                  </p>
                  {bridgeMessage && <p role="status">{bridgeMessage}</p>}
                </form>
              ) : (
                <p>
                  <b>Local bridge is disabled</b>
                  <span>
                    Enable VITE_ENABLE_LOCAL_BRIDGE only on a trusted,
                    provisioned checkout workstation.
                  </span>
                </p>
              )}
              <p>
                <b>Barcode scanner</b>
                <span>Keyboard-emulation supported · focus with F2</span>
              </p>
              <p>
                <b>Receipt printer</b>
                <span>
                  Browser print driver available; raw ESC/POS requires the local
                  bridge
                </span>
              </p>
              <p>
                <b>Cash drawer / scale / customer display</b>
                <span>
                  Not paired. Use the configured local bridge and a validated
                  device driver.
                </span>
              </p>
              <p>
                <b>Card & QR</b>
                <span>
                  Unavailable · acquiring adapter and sandbox credentials
                  required
                </span>
              </p>
              <p>
                <b>Offline / synchronization</b>
                <span>
                  {online ? "Online requests enabled" : "Offline"} · draft
                  recovery only, no offline settlement
                </span>
              </p>
            </div>
          )}
        </Dialog>
      )}
    </div>
  );
}
