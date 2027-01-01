import type { AgyFeishuDB } from '../shared/db.js';
import type { Role } from '../shared/types.js';

const ROLE_WEIGHT: Record<Role, number> = {
  collaborator: 1,
  admin: 2,
  owner: 3,
};

export function roleWeight(role: Role | null): number {
  return role ? ROLE_WEIGHT[role] : 0;
}

/**
 * Resolves the highest effective role for a user across global, chat, and binding scopes.
 */
export function resolveEffectiveRole(
  db: AgyFeishuDB,
  botId: string,
  openId: string,
  context?: { chatId?: string | null; bindingId?: string | null },
): Role | null {
  const perms = db.listPermissions({ botId }).filter((p) => p.openId === openId);
  let best: Role | null = null;

  for (const p of perms) {
    const matches =
      p.scopeType === 'global' ||
      (p.scopeType === 'chat' && Boolean(context?.chatId) && p.scopeId === context?.chatId) ||
      (p.scopeType === 'binding' &&
        Boolean(context?.bindingId) &&
        p.scopeId === context?.bindingId);

    if (matches && roleWeight(p.role) > roleWeight(best)) {
      best = p.role;
    }
  }

  return best;
}

export function canManageSession(role: Role | null): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Collaborators, Admins, and Owners can all open new branch sessions (/new or Router branch).
 * Archiving, switching existing bindings, and interrupting remain Owner/Admin only.
 */
export function canCreateBranch(role: Role | null): boolean {
  return role === 'owner' || role === 'admin' || role === 'collaborator';
}

export function canInterrupt(role: Role | null): boolean {
  return role === 'owner' || role === 'admin';
}

/**
 * Authorization rules for granting/revoking permissions via Feishu chat:
 * - Owner can grant/revoke admin and collaborator (owner itself is managed in Antigravity App UI).
 * - Admin can grant/revoke collaborator only.
 */
export function canGrantOrRevokeInChat(actorRole: Role | null, targetRole: Role): boolean {
  if (actorRole === 'owner') {
    return targetRole === 'admin' || targetRole === 'collaborator';
  }
  if (actorRole === 'admin') {
    return targetRole === 'collaborator';
  }
  return false;
}

/**
 * Authorization rules for answering an interactive Q&A card:
 * - Owner & Admin: can answer any question.
 * - Collaborator: can ONLY answer questions triggered by a turn they initiated.
 * - Unauthorized: denied.
 */
export function checkQuestionAnswerPermission(
  role: Role | null,
  actorOpenId: string,
  initiatorOpenId: string | null,
): { allowed: boolean; reason?: string } {
  if (role === 'owner' || role === 'admin') {
    return { allowed: true };
  }
  if (role === 'collaborator') {
    if (initiatorOpenId && actorOpenId === initiatorOpenId) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: '仅问题发起人、Admin 或 Owner 可以回答此问题。',
    };
  }
  return {
    allowed: false,
    reason: '你暂无权限参与此会话，请联系群内管理员授权后再操作。',
  };
}
