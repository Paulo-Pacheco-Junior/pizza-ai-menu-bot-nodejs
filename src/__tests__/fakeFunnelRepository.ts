import type { FunnelRepository } from "../services/orderFunnelRepository";

/** Repositório em memória para testar o funil sem banco. */
export function createFakeFunnelRepository() {
  const calls: { op: string; args: unknown[] }[] = [];
  const items: { sessionId: string; menuItemId: number }[] = [];
  let confirmed = false;

  const repo: FunnelRepository = {
    async getSelectedNames() {
      return {};
    },
    async addItem(sessionId, menuItemId) {
      calls.push({ op: "addItem", args: [sessionId, menuItemId] });
      items.push({ sessionId, menuItemId });
    },
    async removeItemsOfType(sessionId, type) {
      calls.push({ op: "removeItemsOfType", args: [sessionId, type] });
    },
    async confirm(sessionId) {
      calls.push({ op: "confirm", args: [sessionId] });
      confirmed = true;
    },
    async isConfirmed() {
      return confirmed;
    },
  };

  return { repo, calls, items };
}
