import { getAccount, getChannel } from "./db";
import { withStorageMutation } from "./mutation";
import type { Account, Channel, Env } from "./types";

export class SecurityGateError extends Error {
  constructor(readonly reason: string, message: string, readonly status = 403) { super(message); }
}
/**
 * memberSend is a legacy, read-only signal: member messages are retired and nothing sets it any more, but an old record
 * whose only group signal is memberSend must still count as a group, so mainland group scope never downgrades.
 */
export function isGroupChannel(channel: Channel): boolean {
  return channel.scope === "group" || channel.group === true || channel.memberSend === true || channel.memberIds.some(id => id !== channel.ownerId);
}
export async function requireGroupIdentity(env: Env, ...accountIds: string[]): Promise<void> {
  if (!env.SECURITY) return;
  if (!env.SECURITY.groupsEnabled) {
    await env.SECURITY.audit({ action: "group.authorization", outcome: "denied", reasonCode: "groups_disabled" }, env.SECURITY_CONTEXT);
    throw new SecurityGateError("groups_disabled", "本服务的群组功能暂未开放");
  }
  for (const id of new Set(accountIds)) {
    if (!await env.SECURITY.assertGroupAccess(id, env.SECURITY_CONTEXT)) {
      await env.SECURITY.audit({ action: "group.authorization", outcome: "denied", accountId: id, reasonCode: "group_identity_required" }, env.SECURITY_CONTEXT);
      throw new SecurityGateError("group_identity_required", "使用群组前请完成本服务的手机号验证，或联系支持复核账号状态");
    }
    await env.SECURITY.audit({ action: "group.authorization", outcome: "allowed", accountId: id }, env.SECURITY_CONTEXT);
  }
}

/** Fresh authorization snapshot only. No network operation may run inside this lock. */
export async function authorizeChannelInteraction(env: Env, channel: Channel, actorId = channel.ownerId, forceGroup = false): Promise<Channel> {
  if (!env.SECURITY) return channel;
  return withStorageMutation(env, async () => {
    const fresh = await getChannel(env, channel.id);
    if (!fresh || fresh.suspended) throw new SecurityGateError("channel_unavailable", "通道当前不可用");
    if (actorId !== fresh.ownerId && !fresh.memberIds.includes(actorId)) throw new SecurityGateError("membership_required", "已不在这个通道中");
    if (forceGroup || isGroupChannel(fresh)) await requireGroupIdentity(env, fresh.ownerId, actorId);
    else if (!await env.SECURITY!.assertPublishing(fresh.ownerId, env.SECURITY_CONTEXT)) throw new SecurityGateError("account_unavailable", "账号当前不可用");
    return fresh;
  });
}

/** Re-read accounts and intersect the requested subset with authoritative membership. */
export async function eligibleRecipients(env: Env, channel: Channel, candidates: Account[]): Promise<Account[]> {
  if (!env.SECURITY) return candidates;
  const fresh = await getChannel(env, channel.id);
  if (!fresh || fresh.suspended) return [];
  const group = isGroupChannel(fresh);
  if (group && !await env.SECURITY.assertGroupAccess(fresh.ownerId)) return [];
  if (!await env.SECURITY.assertPublishing(fresh.ownerId)) return [];
  const permitted = new Set(group ? [fresh.ownerId, ...fresh.memberIds] : [fresh.ownerId]);
  const result: Account[] = [];
  for (const id of new Set(candidates.map(a => a.id))) {
    if (!permitted.has(id)) continue;
    const person = await getAccount(env, id);
    if (person && await (group ? env.SECURITY.assertGroupAccess(id) : env.SECURITY.assertPublishing(id))) result.push(person);
  }
  return result;
}
