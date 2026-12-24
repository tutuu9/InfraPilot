export const ROLES = ['viewer', 'operator', 'admin', 'owner'] as const;
export type Role = (typeof ROLES)[number];

export function roleRank(role: Role): number {
  return ROLES.indexOf(role);
}

export function hasRole(actual: Role, required: Role): boolean {
  return roleRank(actual) >= roleRank(required);
}

/** Owners manage everyone; everybody else only manages roles strictly below their own. */
export function canManageRole(actor: Role, target: Role): boolean {
  return actor === 'owner' || (hasRole(actor, 'admin') && roleRank(actor) > roleRank(target));
}
