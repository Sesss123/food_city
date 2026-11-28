import { useState } from "react";
import { IdentityHttpError } from "@retail/api-client";
import { useIdentity } from "../identity.js";
import { InventoryModal } from "../inventory/widgets.js";

export type TerminalRecord = {id:string;branchId:string;code:string;active:boolean;pairedAt?:string|null;lastSeenAt?:string|null;revoked?:boolean};
export function TerminalDetails({terminal,onClose,onSaved}:{terminal:TerminalRecord;onClose:()=>void;onSaved:()=>Promise<unknown>}) {
  const {api,user}=useIdentity();
  const [code,setCode]=useState(terminal.code), [busy,setBusy]=useState(false), [error,setError]=useState(""), [notice,setNotice]=useState("");
  const canEdit=user?.permissions.includes("security.devices.manage") && !terminal.revoked;
  return <InventoryModal title="Terminal details" onClose={onClose} busy={busy}>
    <dl className="space-y-2"><dt>Terminal ID</dt><dd>{terminal.id}</dd><dt>Branch binding</dt><dd>{terminal.branchId}</dd><dt>Pairing</dt><dd>{terminal.revoked ? "Revoked" : terminal.pairedAt ? "Paired" : "Not paired"}</dd><dt>Last seen</dt><dd>{terminal.lastSeenAt ? new Date(terminal.lastSeenAt).toLocaleString() : "Never connected"}</dd></dl>
    <p className="my-3 text-sm">Branch binding is fixed. Register a different terminal for another branch.</p>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <form className="mt-4 space-y-3" onSubmit={async e=>{e.preventDefault();if(busy)return;setBusy(true);setError("");try{await api.updateTerminal(terminal.id,code);await onSaved();setNotice("Terminal updated.");}catch(err){setError(err instanceof IdentityHttpError && err.status===409 ? "Terminal code already exists in this branch." : err instanceof IdentityHttpError && err.status===404 ? "Terminal no longer exists. Refresh the list." : err instanceof Error ? err.message : "Terminal update failed");}finally{setBusy(false);}}}>
      <label>Terminal code<input className="block rounded border p-2" value={code} pattern={"[A-Za-z0-9_\\-]{1,32}"} required maxLength={32} disabled={!canEdit||busy} onChange={e=>setCode(e.target.value)}/></label>
      {canEdit && <button className="rounded bg-emerald-700 px-4 py-2 text-white" disabled={busy}>{busy?"Saving…":"Save terminal changes"}</button>}
    </form>
  </InventoryModal>;
}
