import type { Channel } from "./types";

/**
 * memberSend is a legacy, read-only signal: member messages are retired and nothing sets it any more, but an old record
 * whose only group signal is memberSend must still count as a group.
 */
export function isGroupChannel(channel: Channel): boolean {
  return channel.group === true || channel.memberSend === true || channel.memberIds.some(id => id !== channel.ownerId);
}
