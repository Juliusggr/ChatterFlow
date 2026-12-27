import type { OnlineFan } from "../api";

export function combinePresence(account: OnlineFan[], inbox: OnlineFan[]) {
  const fans = new Map<string, OnlineFan>();
  for (const fan of account) {
    if (fan.online) fans.set(fan.id, fan);
  }
  // Dots in the inbox refresh more frequently than the full account.
  for (const fan of inbox) {
    if (!fan.online) {
      fans.delete(fan.id);
      continue;
    }
    const previous = fans.get(fan.id);
    fans.set(fan.id, {
      ...fan,
      name: fan.name || previous?.name || "",
      username: previous?.username || fan.username,
    });
  }
  return [...fans.values()];
}
