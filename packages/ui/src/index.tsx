import React, { Component, type ReactNode } from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { AuthShell } from "./identity.js";
export { useIdentity } from "./identity.js";
export { InventoryWorkbench } from "./inventory/workbench.js";
import { create } from "zustand";
import { RetailApi } from "@retail/api-client";
const variants = cva(
  "inline-flex items-center rounded-md px-4 py-2 text-sm font-medium focus-visible:outline-2 disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "bg-emerald-700 text-white hover:bg-emerald-800",
        outline: "border border-slate-300 bg-white",
      },
    },
    defaultVariants: { variant: "default" },
  },
);
export function Button({
  asChild = false,
  variant,
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof variants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      className={twMerge(clsx(variants({ variant }), className))}
      {...props}
    />
  );
}
class ErrorBoundary extends Component<
  {
    children: ReactNode;
  },
  {
    failed: boolean;
  }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <main role="alert">Application error. Reload to retry.</main>
    ) : (
      this.props.children
    );
  }
}
const usePreferences = create<{
  autoRefresh: boolean;
  toggle: () => void;
}>((set) => ({
  autoRefresh: true,
  toggle: () => set((s) => ({ autoRefresh: !s.autoRefresh })),
}));
function ServiceStatus({ apiUrl }: { apiUrl: string }) {
  const { autoRefresh, toggle } = usePreferences();
  const query = useQuery({
    queryKey: ["readiness", apiUrl],
    queryFn: ({ signal }) => new RetailApi(apiUrl).readiness(signal),
    refetchInterval: autoRefresh ? 15000 : false,
    retry: 1,
  });
  return (
    <section className="rounded-xl border bg-white p-6 shadow-sm">
      <h2 className="text-xl font-semibold">Infrastructure readiness</h2>
      <p className="mt-2 text-slate-600">
        Live checks against PostgreSQL and Redis.
      </p>
      {query.isPending ? (
        <p role="status">Connecting to API…</p>
      ) : query.isError ? (
        <p role="alert" className="mt-4 text-red-700">
          API unavailable. Check the service and network configuration.
        </p>
      ) : (
        <dl className="my-6 grid grid-cols-2 gap-4">
          {Object.entries(query.data.dependencies).map(([name, ok]) => (
            <div key={name} className="rounded-lg bg-slate-50 p-4">
              <dt className="capitalize">{name}</dt>
              <dd className={ok ? "text-emerald-700" : "text-red-700"}>
                {ok ? "Connected" : "Unavailable"}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="mt-6 flex gap-3">
        <Button
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
        >
          Refresh
        </Button>
        <Button variant="outline" aria-pressed={autoRefresh} onClick={toggle}>
          Auto refresh: {autoRefresh ? "on" : "off"}
        </Button>
      </div>
    </section>
  );
}
const queryClient = new QueryClient();
export function RetailApp({
  title,
  apiUrl,
  children,
  wide = false,
  basename = "/",
  sharedDashboards = false,
}: {
  title: string;
  apiUrl: string;
  children?: ReactNode;
  wide?: boolean;
  basename?: string;
  sharedDashboards?: boolean;
}) {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <AuthShell
          title={title}
          apiUrl={apiUrl}
          status={<ServiceStatus apiUrl={apiUrl} />}
          wide={wide}
          basename={basename}
          sharedDashboards={sharedDashboards}
        >
          {children ?? (
            <section className="rounded-xl border bg-white p-8">
              <h2 className="text-2xl font-semibold">Retail operations</h2>
              <p className="my-4 text-slate-600">
                Your session is verified by the server. Use the navigation to
                manage your sessions and authorized security operations.
              </p>
              <Button asChild>
                <Link to="/status">Check system status</Link>
              </Button>
            </section>
          )}
        </AuthShell>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export { EnterpriseAdmin } from "./procurement/admin.js";
export { ProcurementWorkbench } from "./procurement/workbench.js";

export { FinanceWorkbench } from "./finance/workbench.js";
