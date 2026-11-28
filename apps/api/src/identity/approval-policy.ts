import {canAccessBranch,type IdentityContext} from './types.js';
export function approvalAuthority(action:string):string|null {
  if(action==='staff.disable')return 'staff.manage';
  if(action==='security.role.assign'||action==='security.role.revoke')return 'security.roles.manage';
  if(action==='security.device.revoke')return 'security.devices.manage';
  if(action==='security.policy.update')return 'security.policies.manage';
  if(['pos.refunds.create','pos.voids.create','pos.price_overrides.create','inventory.adjust','purchases.approve','warehouse.transfers.approve','finance.post'].includes(action))return action;
  return null;
}
export function canApprove(context:Pick<IdentityContext,'permissions'|'globalPermissions'|'branchId'>,action:string,branchId:string|null){
  const authority=approvalAuthority(action);if(!authority||!canAccessBranch(context,'security.approvals.approve',branchId))return false;
  return ['staff.manage','security.roles.manage','security.policies.manage'].includes(authority)?context.globalPermissions.includes(authority):canAccessBranch(context,authority,branchId);
}
