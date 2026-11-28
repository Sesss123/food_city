import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  BrowserRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useNavigate,
} from "react-router-dom";
import { IdentityApi, IdentityHttpError } from "@retail/api-client";
import {
  approvalListSchema,
  deviceListSchema,
  resultSchema,
  roleListSchema,
  sessionListSchema,
  userListSchema,
  type IdentityView,
} from "@retail/api-client";
import { SetupWizard } from "./identity/setup.js";
const AuthContext = createContext<{
  api: IdentityApi;
  user: IdentityView | null;
  reload: () => Promise<void>;
}>({} as never);
export const useIdentity = () => useContext(AuthContext);
const useAuth = useIdentity;
const field =
  "block w-full rounded border border-slate-300 bg-white p-2 text-slate-900";
const button =
  "rounded bg-emerald-700 px-4 py-2 text-white disabled:opacity-50";
const mfaEnabled =
  (globalThis as { __RETAIL_MFA_ENABLED__?: boolean })
    .__RETAIL_MFA_ENABLED__ ?? false;
function Form({
  children,
  submit,
  submitLabel = "Save changes",
}: {
  children: ReactNode;
  submit: () => Promise<void>;
  submitLabel?: string;
}) {
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await submit();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={(event) => void onSubmit(event)} className="space-y-4">
      {children}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      <button className={button} disabled={busy}>
        {busy ? "Working…" : submitLabel}
      </button>
    </form>
  );
}
function Input({
  label,
  value,
  onChange,
  type = "text",
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
}) {
  return (
    <label className="block text-sm font-medium">
      {label}
      <input
        className={field}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        required
      />
    </label>
  );
}
function Gate({
  permission,
  children,
}: {
  permission?: string;
  children: ReactNode;
}) {
  const { user } = useAuth();
  if (!user) return <Navigate to="/login" replace />;
  if (user.mfaRequired && !user.mfaVerified)
    return <Navigate to="/mfa-enrollment" replace />;
  if (permission && !user.permissions.includes(permission))
    return <Navigate to="/access-denied" replace />;
  return <>{children}</>;
}
function SharedLogin() {
  useEffect(() => {
    window.location.replace("/login");
  }, []);
  return <p role="status">Opening sign-in…</p>;
}
const dashboardLinks = [
  { href: "/pos", label: "POS", description: "Open a till, ring up items, and take payments." },
  { href: "/admin/", label: "Admin", description: "Manage products, prices, staff, and branches." },
  { href: "/warehouse/", label: "Warehouse", description: "Check stock, receive goods, and manage transfers." },
];

function DashboardHome() {
  return (
    <section className="mx-auto max-w-5xl">
      <h2 className="mb-2 text-2xl font-semibold">Choose a dashboard</h2>
      <div className="mt-6 grid gap-4 sm:grid-cols-3">
        {dashboardLinks.map(({ href, label, description }) => (
          <a key={href} href={href} className="rounded-xl border border-slate-200 bg-white p-5 hover:border-emerald-700 focus-visible:outline-emerald-700">
            <span className="block font-semibold text-emerald-800">{label}</span>
            <span className="mt-2 block text-sm text-slate-600">{description}</span>
          </a>
        ))}
      </div>
    </section>
  );
}
function Login() {
  const { api, reload, user } = useAuth();
  const nav = useNavigate();
  const [organization, setOrganization] = useState(""),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [code, setCode] = useState(""),
    [challenge, setChallenge] = useState(false),
    [branches, setBranches] = useState<Array<{ id: string; name: string }>>([]),
    [branchId, setBranch] = useState("");
  if (user)
    return (
      <Navigate
        to={user.mfaRequired && !user.mfaVerified ? "/mfa-enrollment" : "/"}
        replace
      />
    );
  return (
    <section className="mx-auto max-w-md">
      <h2 className="mb-6 text-2xl font-semibold">
        {challenge ? "Verify your identity" : "Sign in"}
      </h2>
      <Form
        submitLabel={challenge ? "Verify identity" : "Sign in"}
        submit={async () => {
          if (challenge) {
            await api.challenge(code);
            setCode("");
            await reload();
            nav("/");
            return;
          }
          const result = await api.login({
            organization,
            email,
            password,
            branchId: branchId || null,
            deviceName: "Browser",
          });
          if (result.branchSelectionRequired) {
            setBranches(result.branches ?? []);
            return;
          }
          setPassword("");
          if (result.mfaRequired) {
            setChallenge(true);
            return;
          }
          await reload();
          nav("/");
        }}
      >
        {challenge ? (
          <Input
            label="Authenticator or recovery code"
            value={code}
            onChange={setCode}
            autoComplete="one-time-code"
          />
        ) : (
          <>
            <Input
              label="Organization code"
              value={organization}
              onChange={setOrganization}
              autoComplete="organization"
            />
            <Input
              label="Email"
              value={email}
              onChange={setEmail}
              type="email"
              autoComplete="username"
            />
            <Input
              label="Password"
              value={password}
              onChange={setPassword}
              type="password"
              autoComplete="current-password"
            />
            {branches.length > 0 && (
              <label className="block">
                Branch
                <select
                  className={field}
                  value={branchId}
                  onChange={(e) => setBranch(e.target.value)}
                  required
                >
                  <option value="">Select branch</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
      </Form>
      <div className="mt-6 flex flex-wrap gap-4">
        <Link to="/forgot-password">Recover password</Link>
        <Link to="/status">Check system status</Link>
        <Link to="/pair-device">Pair terminal</Link>
      </div>
    </section>
  );
}
function Forgot() {
  const { api } = useAuth();
  const [organization, setOrganization] = useState(""),
    [email, setEmail] = useState(""),
    [message, setMessage] = useState("");
  return (
    <section className="mx-auto max-w-md">
      <h2 className="mb-4 text-xl font-semibold">Password recovery</h2>
      <Form
        submitLabel="Send recovery instructions"
        submit={async () => {
          const result = await api.mutate("auth/forgot-password", {
            organization,
            email,
          });
          setMessage(String(result.message));
        }}
      >
        <Input
          label="Organization code"
          value={organization}
          onChange={setOrganization}
        />
        <Input label="Email" value={email} onChange={setEmail} type="email" />
      </Form>
      <p role="status" className="mt-4">
        {message}
      </p>
    </section>
  );
}
function Reset() {
  const { api } = useAuth();
  const [token] = useState(
    () => new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "",
  );
  useEffect(() => {
    window.history.replaceState(null, "", window.location.pathname);
  }, []);
  const [password, setPassword] = useState(""),
    [code, setCode] = useState(""),
    [done, setDone] = useState(false);
  return (
    <section className="mx-auto max-w-md">
      <h2 className="mb-4 text-xl font-semibold">Set a new password</h2>
      {done ? (
        <p role="status">
          Password reset. <Link to="/login">Sign in again</Link>.
        </p>
      ) : (
        <Form
          submitLabel="Reset password"
          submit={async () => {
            await api.mutate("auth/reset-password", {
              token,
              password,
              ...(code ? { code } : {}),
            });
            setPassword("");
            setCode("");
            setDone(true);
          }}
        >
          <Input
            label="New password (15–128 characters)"
            value={password}
            onChange={setPassword}
            type="password"
            autoComplete="new-password"
          />
          {mfaEnabled && (
            <label className="block">
              Authenticator or recovery code
              <input
                className={field}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="one-time-code"
              />
            </label>
          )}
        </Form>
      )}
    </section>
  );
}
function Enroll() {
  const { api, user, reload } = useAuth();
  const [password, setPassword] = useState(""),
    [secret, setSecret] = useState(""),
    [code, setCode] = useState(""),
    [enrollmentExpiresAt, setEnrollmentExpiresAt] = useState(""),
    [enrollmentExpired, setEnrollmentExpired] = useState(false),
    [codes, setCodes] = useState<string[]>([]);
  useEffect(() => {
    if (!secret || !enrollmentExpiresAt) return;
    const timer = setTimeout(
      () => {
        setSecret("");
        setCode("");
        setEnrollmentExpired(true);
      },
      Math.max(0, Date.parse(enrollmentExpiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [secret, enrollmentExpiresAt]);
  if (!user) return <Navigate to="/login" />;
  return (
    <section className="max-w-xl">
      <h2 className="mb-4 text-xl font-semibold">Authenticator enrollment</h2>
      <p className="mb-4">
        Privileged access requires MFA. Configure a TOTP authenticator using the
        secret below. This secret and recovery codes are shown only during
        setup.
      </p>
      {enrollmentExpired && (
        <p role="status">
          Enrollment expired. Re-enter your password to start again.
        </p>
      )}
      {codes.length ? (
        <>
          <p>Store these recovery codes securely; each works once.</p>
          <pre className="my-4 overflow-auto rounded bg-white p-4">
            {codes.join("\n")}
          </pre>
          <button
            className={button}
            onClick={() => {
              setCodes([]);
              setSecret("");
              void reload();
            }}
          >
            I have stored my recovery codes
          </button>
          <Link className="ml-4" to="/">
            Return to operations
          </Link>
        </>
      ) : secret ? (
        <Form
          submitLabel="Confirm authenticator"
          submit={async () => {
            const result = await api.confirmMfa(code);
            setCodes(result.recoveryCodes);
            setSecret("");
            setCode("");
            await reload();
          }}
        >
          <p className="break-all rounded bg-white p-4 font-mono">{secret}</p>
          <p>
            Complete setup before{" "}
            {new Date(enrollmentExpiresAt).toLocaleTimeString()}.
          </p>
          <button
            type="button"
            className="underline"
            onClick={() => {
              setSecret("");
              setCode("");
            }}
          >
            Restart enrollment
          </button>
          <Input
            label="Six-digit authenticator code"
            value={code}
            onChange={setCode}
            autoComplete="one-time-code"
          />
        </Form>
      ) : (
        <Form
          submitLabel="Set up authenticator"
          submit={async () => {
            const result = await api.enrollMfa(password);
            setPassword("");
            setSecret(result.secret);
            setEnrollmentExpiresAt(result.expiresAt);
            setEnrollmentExpired(false);
          }}
        >
          <Input
            label="Current password"
            value={password}
            onChange={setPassword}
            type="password"
            autoComplete="current-password"
          />
        </Form>
      )}
    </section>
  );
}
function StepUpPage() {
  const { api, reload } = useAuth();
  const [password, setPassword] = useState(""),
    [code, setCode] = useState(""),
    [done, setDone] = useState(false);
  return (
    <section className="max-w-md">
      <h2 className="mb-4 text-xl font-semibold">Confirm privileged access</h2>
      <p className="mb-4">
        {mfaEnabled
          ? "Re-enter your password and a fresh authenticator or recovery code."
          : "Re-enter your password to confirm this privileged action."}
      </p>
      <Form
        submitLabel="Confirm privileged access"
        submit={async () => {
          await api.mutate("auth/step-up", {
            password,
            ...(mfaEnabled ? { code } : {}),
          });
          setPassword("");
          setCode("");
          await reload();
          setDone(true);
        }}
      >
        <Input
          label="Current password"
          value={password}
          onChange={setPassword}
          type="password"
        />
        {mfaEnabled && (
          <Input
            label="Authenticator or recovery code"
            value={code}
            onChange={setCode}
          />
        )}
      </Form>
      {done && (
        <p role="status">
          Step-up confirmed. You can now retry the privileged action.
        </p>
      )}
    </section>
  );
}
function Sessions() {
  const { api, reload, user } = useAuth();
  const [sessions, setSessions] = useState<
      ReturnType<typeof sessionListSchema.parse>
    >([]),
    [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setSessions(await api.request("auth/sessions", sessionListSchema));
    } catch (e) {
      setError(String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold">Your sessions</h2>
      {error && <p role="alert">{error}</p>}
      <ul className="space-y-3">
        {sessions.map((s) => (
          <li className="rounded border bg-white p-4" key={s.id}>
            <p>
              {s.deviceName} {s.id === user?.sessionId ? "(current)" : ""} ·{" "}
              {s.revokedAt ? "Revoked" : "Open"}
            </p>
            <p className="text-sm">
              Last active: {new Date(s.lastSeenAt).toLocaleString()} · Expires:{" "}
              {new Date(s.expiresAt).toLocaleString()}
            </p>
            {!s.revokedAt && (
              <button
                className="mt-2 underline"
                onClick={() =>
                  void api
                    .mutate("auth/sessions/" + s.id + "/revoke")
                    .then(async () => {
                      await load();
                      await reload();
                    })
                    .catch((e) => setError(String(e)))
                }
              >
                Revoke session
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
function ApprovedAction({
  action,
  targetId,
  path,
  label,
}: {
  action: string;
  targetId: string;
  path: string;
  label: string;
}) {
  const { api } = useAuth();
  const [approvalId, setApproval] = useState(""),
    [done, setDone] = useState(false);
  return (
    <div className="my-2 text-sm">
      {done ? (
        <span role="status">Completed</span>
      ) : (
        <Form
          submitLabel={approvalId ? label : `Request approval: ${label}`}
          submit={async () => {
            if (!approvalId) {
              const result = await api.mutate("security/approvals", {
                action,
                targetId,
                branchId: null,
              });
              setApproval(String(result.id));
              return;
            }
            await api.mutate(path, { approvalId });
            setDone(true);
          }}
        >
          <p>
            {approvalId
              ? "Approval " +
                approvalId +
                " requires a different approver before execution."
              : label + " requires supervisor approval."}
          </p>
        </Form>
      )}
    </div>
  );
}
function Users() {
  const { api, user } = useAuth();
  const [users, setUsers] = useState<ReturnType<typeof userListSchema.parse>>(
      [],
    ),
    [roles, setRoles] = useState<ReturnType<typeof roleListSchema.parse>>([]),
    [branches, setBranches] = useState<Array<{ id: string; code: string; name: string }>>([]),
    [error, setError] = useState("");
  const [email, setEmail] = useState(""),
    [name, setName] = useState(""),
    [password, setPassword] = useState(""),
    [target, setTarget] = useState(""),
    [role, setRole] = useState(""),
    [branch, setBranch] = useState(""),
    [approval, setApproval] = useState(""),
    [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<{ id: string; email: string; displayName: string } | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [editNotice, setEditNotice] = useState("");
  const load = useCallback(async () => {
    try {
      setUsers(await api.request("security/users", userListSchema));
      if (user?.globalPermissions.includes("security.roles.read"))
        setRoles(await api.request("security/roles", roleListSchema));
      if (user?.globalPermissions.includes("settings.manage"))
        setBranches(await api.branches());
    } catch (e) {
      setError(String(e));
    }
  }, [api, user]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold">Users and role assignments</h2>
      {error && <p role="alert">{error}</p>}
      <label className="mb-4 block max-w-md text-sm font-medium">Search staff<input className={field} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or email" /></label>
      <div className="mb-8 overflow-auto">
        <table className="w-full text-left">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Status</th>
              <th>Assignments</th>
            </tr>
          </thead>
          <tbody>
            {users.filter((u) => !search || `${u.displayName} ${u.email}`.toLowerCase().includes(search.toLowerCase())).map((u) => (
              <tr className="border-t" key={u.id}>
                <td className="p-2">
                  {u.displayName}
                  <small className="block">{u.id}</small>
                </td>
                <td>{u.email}</td>
                <td>
                  {u.active ? "Active" : "Disabled"}
                  {u.id !== user?.userId && user?.globalPermissions.includes("staff.manage") && (
                    <button type="button" className="ml-2 underline" onClick={() => { setEditError(""); setEditNotice(""); setEditing({ id: u.id, email: u.email, displayName: u.displayName }); }}>
                      Edit
                    </button>
                  )}
                  {u.active &&
                    u.id !== user?.userId &&
                    user?.globalPermissions.includes("staff.manage") && (
                      <ApprovedAction
                        action="staff.disable"
                        targetId={u.id}
                        path={"security/users/" + u.id + "/disable"}
                        label="Disable user"
                      />
                    )}
                </td>
                <td>
                  {u.assignments.map((a) => (
                    <div key={a.id}>
                      {a.role} · {a.branchId ?? "Organization"}
                      {u.id !== user?.userId &&
                        user?.globalPermissions.includes(
                          "security.roles.manage",
                        ) && (
                          <ApprovedAction
                            action="security.role.revoke"
                            targetId={a.id}
                            path={"security/assignments/" + a.id + "/revoke"}
                            label="Revoke assignment"
                          />
                        )}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {user?.globalPermissions.includes("staff.manage") && (
        <div className="grid gap-8 md:grid-cols-2">
          <div>
            <h3 className="mb-3 font-semibold">Create user</h3>
            <Form
              submitLabel="Create user"
              submit={async () => {
                await api.mutate("security/users", {
                  email,
                  displayName: name,
                  password,
                });
                setPassword("");
                setNotice(
                  "User created without roles. A separate approved assignment is required.",
                );
                await load();
              }}
            >
              <Input label="Display name" value={name} onChange={setName} />
              <Input
                label="Email"
                value={email}
                onChange={setEmail}
                type="email"
              />
              <Input
                label="Initial password (15–128 characters)"
                value={password}
                onChange={setPassword}
                type="password"
                autoComplete="new-password"
              />
            </Form>
          </div>
          <div>
            <h3 className="mb-3 font-semibold">Assign a role</h3>
            <Form
              submitLabel={approval ? "Assign approved role" : "Request role assignment"}
              submit={async () => {
                if (!approval) {
                  const result = await api.mutate("security/approvals", {
                    action: "security.role.assign",
                    targetId: target,
                    roleId: role,
                    branchId: branch || null,
                    expiresAt: null,
                  });
                  setApproval(String(result.id));
                  setNotice(
                    "Approval requested. A different authorized person must approve it before you submit again.",
                  );
                  return;
                }
                await api.mutate("security/users/" + target + "/roles", {
                  roleId: role,
                  branchId: branch || null,
                  expiresAt: null,
                  approvalId: approval,
                });
                setApproval("");
                setNotice("Role assigned; the user must sign in again.");
                await load();
              }}
            >
              <label>
                User
                <select
                  className={field}
                  value={target}
                  onChange={(e) => {
                    setTarget(e.target.value);
                    setApproval("");
                  }}
                  required
                >
                  <option value="">Select user</option>
                  {users
                    .filter((u) => u.id !== user.userId)
                    .map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.displayName}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Role
                <select
                  className={field}
                  value={role}
                  onChange={(e) => {
                    setRole(e.target.value);
                    setApproval("");
                  }}
                  required
                >
                  <option value="">Select role</option>
                  {roles.map((r) => (
                    <option value={r.id} key={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                  Branch assignment
                <select
                  className={field}
                  value={branch}
                  onChange={(e) => {
                    setBranch(e.target.value);
                    setApproval("");
                  }}
                >
                  <option value="">Organization scope</option>
                  {branches.map((b) => <option value={b.id} key={b.id}>{b.code} · {b.name}</option>)}
                </select>
              </label>
              <label>
                Approval ID
                <input
                  className={field}
                  value={approval}
                  onChange={(e) => setApproval(e.target.value)}
                />
              </label>
            </Form>
          </div>
        </div>
      )}
      {editing && (
        <div role="dialog" aria-modal="true" aria-labelledby="edit-staff-title" className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4">
          <form className="w-full max-w-lg space-y-4 rounded-xl bg-white p-5" onSubmit={(event) => { event.preventDefault(); if (editBusy) return; setEditBusy(true); setEditError(""); setEditNotice(""); void api.updateUserProfile(editing.id, { email: editing.email, displayName: editing.displayName }).then(async () => { setEditNotice("Staff profile updated."); setEditing(null); await load(); }).catch((e) => setEditError(String(e))).finally(() => setEditBusy(false)); }}>
            <h3 id="edit-staff-title" className="text-lg font-semibold">Edit staff profile</h3>
            {editError && <p role="alert" className="text-red-700">{editError}</p>}
            {editNotice && <p role="status" className="text-emerald-700">{editNotice}</p>}
            <Input label="Display name" value={editing.displayName} onChange={(value) => setEditing({ ...editing, displayName: value })} />
            <Input label="Email" type="email" value={editing.email} onChange={(value) => setEditing({ ...editing, email: value })} />
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded border px-4 py-2" onClick={() => setEditing(null)} disabled={editBusy}>Cancel</button>
              <button className={button} disabled={editBusy || !editing.displayName.trim() || !editing.email.trim()}>{editBusy ? "Saving…" : "Save changes"}</button>
            </div>
          </form>
        </div>
      )}
      <p role="status" className="my-4">
        {notice}
      </p>
    </section>
  );
}
function Roles() {
  const { api } = useAuth();
  const [roles, setRoles] = useState<ReturnType<typeof roleListSchema.parse>>(
      [],
    ),
    [code, setCode] = useState(""),
    [name, setName] = useState(""),
    [permissions, setPermissions] = useState(""),
    [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setRoles(await api.request("security/roles", roleListSchema));
    } catch (e) {
      setError(String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold">Roles</h2>
      {error && <p role="alert">{error}</p>}
      <div className="mb-6 grid gap-4 md:grid-cols-2">
        {roles.map((r) => (
          <article className="rounded border bg-white p-4" key={r.id}>
            <h3 className="font-semibold">
              {r.name} {r.systemRole ? "· built-in" : ""}
            </h3>
            <p className="text-sm">{r.permissions.join(", ")}</p>
          </article>
        ))}
      </div>
      <h3 className="mb-4 font-semibold">Create a custom role</h3>
      <Form
        submitLabel="Create role"
        submit={async () => {
          await api.mutate("security/roles", {
            code,
            name,
            permissions: permissions
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          });
          await load();
        }}
      >
        <Input label="Role code" value={code} onChange={setCode} />
        <Input label="Display name" value={name} onChange={setName} />
        <Input
          label="Permission codes (comma separated, limited to your authority)"
          value={permissions}
          onChange={setPermissions}
        />
      </Form>
    </section>
  );
}
function ApprovalsPage() {
  const { api, user } = useAuth();
  const [items, setItems] = useState<
      ReturnType<typeof approvalListSchema.parse>
    >([]),
    [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setItems(await api.request("security/approvals", approvalListSchema));
    } catch (e) {
      setError(String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold">Supervisor approvals</h2>
      {error && <p role="alert">{error}</p>}
      <button className="mb-4 underline" onClick={() => void load()}>
        Refresh
      </button>
      <ul className="space-y-3">
        {items.map((a) => (
          <li className="rounded border bg-white p-4" key={a.id}>
            <strong>
              {a.action} · {a.status}
            </strong>
            <pre className="overflow-auto rounded bg-slate-50 p-3 text-sm">
              {JSON.stringify(a.payload, null, 2)}
            </pre>
            <p className="break-all">
              Approval: {a.id}
              <br />
              Target: {a.targetId}
              <br />
              Requester: {a.requesterId}
              <br />
              Branch: {a.branchId ?? "Organization"}
              <br />
              Expires: {new Date(a.expiresAt).toLocaleString()}
            </p>
            {a.status === "pending" &&
              a.canApprove &&
              a.requesterId !== user?.userId &&
              user?.permissions.includes("security.approvals.approve") && (
                <div className="mt-3 flex gap-4">
                  {[true, false].map((approve) => (
                    <button
                      key={String(approve)}
                      className={button}
                      onClick={() =>
                        void api
                          .mutate("security/approvals/" + a.id + "/decision", {
                            approve,
                          })
                          .then(load)
                          .catch((e) => setError(String(e)))
                      }
                    >
                      {approve ? "Approve" : "Deny"}
                    </button>
                  ))}
                </div>
              )}
          </li>
        ))}
      </ul>
    </section>
  );
}
function Devices() {
  const { api, user, reload } = useAuth();
  const [items, setItems] = useState<ReturnType<typeof deviceListSchema.parse>>(
      [],
    ),
    [error, setError] = useState(""),
    [name, setName] = useState(""),
    [branch, setBranch] = useState(""),
    [terminal, setTerminal] = useState(""),
    [credential, setCredential] = useState("");
  const load = useCallback(async () => {
    try {
      setItems(await api.request("security/devices", deviceListSchema));
    } catch (e) {
      setError(String(e));
    }
  }, [api]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold">Devices</h2>
      {error && <p role="alert">{error}</p>}
      <ul className="mb-6 space-y-3">
        {items.map((d) => (
          <li className="rounded border bg-white p-3" key={d.id}>
            {d.name} · {d.kind} · {d.revokedAt ? "Revoked" : "Active"}
            {!d.revokedAt &&
              user?.permissions.includes("security.devices.manage") && (
                <ApprovedAction
                  action="security.device.revoke"
                  targetId={d.id}
                  path={"security/devices/" + d.id + "/revoke"}
                  label="Revoke device"
                />
              )}
            <small className="block">
              {d.id} · Branch: {d.branchId ?? "None"}
            </small>
            {d.kind === "browser" &&
              d.ownerId === user?.userId &&
              !d.revokedAt && (
                <button
                  className="underline"
                  onClick={() =>
                    void api
                      .mutate("security/devices/" + d.id + "/self-revoke")
                      .then(async () => {
                        await load();
                        await reload();
                      })
                      .catch((e) => setError(String(e)))
                  }
                >
                  Revoke my browser device
                </button>
              )}
          </li>
        ))}
      </ul>
      {user?.permissions.includes("security.devices.manage") && (
        <>
          <h3 className="mb-4 font-semibold">
            Register an existing terminal device
          </h3>
          <Form
            submitLabel="Register terminal device"
            submit={async () => {
              const result = await api.mutate("security/devices", {
                name,
                branchId: branch,
                terminalId: terminal,
              });
              setCredential(String(result.credential));
              await load();
            }}
          >
            <Input label="Device name" value={name} onChange={setName} />
            <Input label="Branch UUID" value={branch} onChange={setBranch} />
            <Input
              label="Terminal UUID"
              value={terminal}
              onChange={setTerminal}
            />
          </Form>
          {credential && (
            <div className="mt-4">
              <p>
                Pairing credential: transfer securely to the terminal. Shown
                once.
              </p>
              <code className="break-all">{credential}</code>
              <button
                className="ml-4 underline"
                onClick={() => setCredential("")}
              >
                Dismiss
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
function Pair() {
  const { api } = useAuth();
  const [credential, setCredential] = useState(""),
    [done, setDone] = useState(false);
  return (
    <section className="max-w-md">
      <h2 className="mb-4 text-xl font-semibold">Pair registered terminal</h2>
      <Form
        submitLabel="Pair terminal"
        submit={async () => {
          await api.mutate("auth/pair-device", { credential });
          setCredential("");
          setDone(true);
        }}
      >
        <Input
          label="One-time enrollment transfer credential"
          type="password"
          value={credential}
          onChange={setCredential}
          autoComplete="off"
        />
      </Form>
      {done && (
        <p>
          Terminal paired in an HttpOnly cookie.{" "}
          <Link to="/login">Sign in</Link>.
        </p>
      )}
    </section>
  );
}
function AuditPage() {
  const { api } = useAuth();
  const [records, setRecords] = useState<Record<string, unknown>[] | null>(null),
    [error, setError] = useState("");
  const [verification, setVerification] = useState("");
  useEffect(() => {
    void api
      .request("security/audit", {
        parse: (value: unknown) => {
          if (!Array.isArray(value)) throw new Error("Invalid audit response");
          return value as Record<string, unknown>[];
        },
      })
      .then(setRecords)
      .catch((e) => setError(String(e)));
  }, [api]);
  return (
    <section>
      <h2 className="mb-4 text-xl font-semibold">Audit trail</h2>
      {error && <p role="alert">{error}</p>}
      {!records && !error && <p role="status">Loading audit events…</p>}
      {records?.length === 0 && <p>No audit events found.</p>}
      {!!records?.length && <div className="max-h-[60vh] overflow-auto rounded border">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">Organization audit events</caption>
          <thead><tr>{["Time", "Action", "Actor", "Branch", "Target", "Details"].map(label => <th key={label} scope="col" className="p-3">{label}</th>)}</tr></thead>
          <tbody>{records.map((record, index) => <tr key={String(record.id ?? index)} className="border-t">
            <td className="p-3 whitespace-nowrap">{record.occurredAt ? new Date(String(record.occurredAt)).toLocaleString() : "—"}</td>
            <td className="p-3">{String(record.action ?? "—")}</td>
            <td className="p-3 break-all">{String(record.actorId ?? "System")}</td>
            <td className="p-3 break-all">{String(record.branchId ?? "Organization")}</td>
            <td className="p-3 break-all">{String(record.targetType ?? "")} {String(record.targetId ?? "—")}</td>
            <td className="p-3"><details><summary>View event details</summary><pre className="max-w-sm overflow-auto text-xs">{JSON.stringify(record, null, 2)}</pre></details></td>
          </tr>)}</tbody>
        </table>
      </div>}
      {verification && <p role="status">{verification}</p>}
      <Form
        submitLabel="Verify audit chain"
        submit={async () => {
          const result = await api.request("security/audit/verify", resultSchema);
          setVerification(`Audit verification result: ${JSON.stringify(result)}`);
        }}
      >
        <p>
          Verify the tenant chain and export its signed checkpoint. Store
          checkpoints outside this database.
        </p>
      </Form>
    </section>
  );
}
export function AuthShell({
  apiUrl,
  title,
  status,
  children,
  wide = false,
  basename = "/",
  sharedDashboards = false,
}: {
  apiUrl: string;
  title: string;
  status: ReactNode;
  children: ReactNode;
  wide?: boolean;
  basename?: string;
  sharedDashboards?: boolean;
}) {
  const sharedHome = sharedDashboards && basename === "/";
  const api = useMemo(() => new IdentityApi(apiUrl), [apiUrl]);
  const [user, setUser] = useState<IdentityView | null>(null),
    [loading, setLoading] = useState(true),
    [networkError, setNetworkError] = useState("");
  const reload = useCallback(async () => {
    try {
      setUser(await api.me());
      setNetworkError("");
    } catch (error) {
      setUser(null);
      if (!(error instanceof IdentityHttpError && error.status === 401))
        setNetworkError("Authentication service unavailable or access denied.");
    } finally {
      setLoading(false);
    }
  }, [api]);
  useEffect(() => {
    void reload();
    const offline = () => {
      setUser(null);
      setNetworkError(
        "Offline authentication and privileged access are disabled.",
      );
    };
    window.addEventListener("offline", offline);
    window.addEventListener("online", reload);
    return () => {
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", reload);
    };
  }, [reload]);
  useEffect(() => {
    if (!user) return;
    const timer = setTimeout(
      () => setUser(null),
      Math.max(0, Date.parse(user.expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [user]);
  return (
    <AuthContext.Provider value={{ api, user, reload }}>
      <BrowserRouter basename={sharedDashboards ? basename.replace(/\/$/, "") || "/" : basename}>
        <div className="min-h-screen bg-slate-50 text-slate-900">
          <header className="border-b bg-white px-8 py-5">
            <span className="text-xs font-bold uppercase tracking-widest text-emerald-700">
              Food City · Retail operations
            </span>
            <h1 className="mt-1 text-2xl font-bold">{title}</h1>
          </header>
          <main className={wide ? "w-full px-4 py-6 sm:px-6 lg:px-8" : "mx-auto max-w-6xl px-6 py-8"}>
            <nav
              aria-label="Main navigation"
              className="mb-8 flex flex-wrap gap-4"
            >
              {sharedDashboards ? <a href="/">Dashboards</a> : <Link to="/">Overview</Link>}
              <Link to="/status">System status</Link>
              {user && (
                <>
                  {sharedDashboards && (
                    <>
                      {dashboardLinks.map(({ href, label }) => <a key={href} href={href}>{label}</a>)}
                    </>
                  )}
                  <Link to="/sessions">Sessions</Link>
                  <Link to="/devices">Devices</Link>
                  <Link to="/step-up">Step-up</Link>
                  <Link to="/approvals">Approvals</Link>
                  {(!sharedDashboards || basename === "/admin/") && user.permissions.includes("staff.read") && (
                    <Link to="/users">Users</Link>
                  )}
                  {(!sharedDashboards || basename === "/admin/") && user.globalPermissions.includes("security.roles.read") && (
                    <Link to="/roles">Roles</Link>
                  )}
                  {(!sharedDashboards || basename === "/admin/") && user.permissions.includes("security.audit.read") && (
                    <Link to="/audit">Audit</Link>
                  )}
                  {(!sharedDashboards || basename === "/admin/") && user.permissions.includes("settings.manage") && (
                    <Link to="/setup">Setup</Link>
                  )}
                  <button
                    className="underline"
                    onClick={() =>
                      void api
                        .logout()
                        .then(() => setUser(null))
                        .catch(() =>
                          setNetworkError(
                            "Sign-out could not be confirmed. Retry while connected.",
                          ),
                        )
                    }
                  >
                    Sign out
                  </button>
                </>
              )}
            </nav>
            {networkError && (
              <p role="status" className="mb-4 text-amber-800">
                {networkError}
              </p>
            )}
            {loading ? (
              <p role="status">Checking session…</p>
            ) : (
              <Routes>
                <Route path="/login" element={sharedDashboards && basename !== "/" ? <SharedLogin /> : <Login />} />
                <Route path="/forgot-password" element={<Forgot />} />
                <Route path="/reset-password" element={<Reset />} />
                <Route path="/pair-device" element={<Pair />} />
                <Route
                  path="/mfa-enrollment"
                  element={mfaEnabled ? <Enroll /> : <Navigate to="/" replace />}
                />
                <Route path="/status" element={status} />
                <Route path="/setup" element={<Gate permission="settings.manage"><SetupWizard /></Gate>} />
                <Route
                  path="/access-denied"
                  element={
                    <section role="alert">
                      <h2 className="text-xl font-semibold">Access denied</h2>
                      <p>
                        Your account does not have access in this branch
                        context.
                      </p>
                    </section>
                  }
                />
                <Route path="/" element={<Gate>{sharedHome ? <DashboardHome /> : children}</Gate>} />
                {sharedHome && <Route path="/pos" element={<Gate>{children}</Gate>} />}
                <Route
                  path="/sessions"
                  element={
                    <Gate>
                      <Sessions />
                    </Gate>
                  }
                />
                <Route
                  path="/step-up"
                  element={
                    <Gate>
                      <StepUpPage />
                    </Gate>
                  }
                />
                <Route
                  path="/users"
                  element={
                    <Gate permission="staff.read">
                      <Users />
                    </Gate>
                  }
                />
                <Route
                  path="/roles"
                  element={
                    <Gate permission="security.roles.read">
                      <Roles />
                    </Gate>
                  }
                />
                <Route
                  path="/devices"
                  element={
                    <Gate>
                      <Devices />
                    </Gate>
                  }
                />
                <Route
                  path="/approvals"
                  element={
                    <Gate>
                      <ApprovalsPage />
                    </Gate>
                  }
                />
                <Route
                  path="/audit"
                  element={
                    <Gate permission="security.audit.read">
                      <AuditPage />
                    </Gate>
                  }
                />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            )}
          </main>
        </div>
      </BrowserRouter>
    </AuthContext.Provider>
  );
}
