import type { DashboardAdminUser, DashboardAppGrant } from "@nl-types";

/** What an operator asked to do to one user; the page hosts one set of dialogs for every row. */
export type AdminAction =
  | { kind: "budget"; user: DashboardAdminUser }
  | { kind: "revoke"; user: DashboardAdminUser; grant?: DashboardAppGrant }
  | { kind: "status"; user: DashboardAdminUser };

export function displayName(user: Pick<DashboardAdminUser, "name" | "email">): string {
  return user.name.trim() || user.email;
}

export function grantLabel(grant: DashboardAppGrant): string {
  return grant.deviceName ? `${grant.clientName} on ${grant.deviceName}` : grant.clientName;
}
