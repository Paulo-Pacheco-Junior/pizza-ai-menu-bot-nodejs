import { prisma } from "../prisma/client";
import { orderService } from "./orderService";

/**
 * Persistência do funil conversacional. O banco (Order/OrderItem) é a fonte de
 * verdade; o carrinho PENDING da sessão é compartilhado com o REST /cart.
 */
export interface FunnelRepository {
  /** Nome do item de cada tipo presente no carrinho PENDING da sessão. */
  getSelectedNames(sessionId: string): Promise<{
    pizza?: string;
    bebida?: string;
    sobremesa?: string;
  }>;
  /** Adiciona um item do cardápio ao carrinho da sessão. */
  addItem(sessionId: string, menuItemId: number): Promise<void>;
  /** Remove todos os itens de um tipo (usado ao trocar de sabor). */
  removeItemsOfType(sessionId: string, type: "pizza" | "bebida" | "sobremesa"): Promise<void>;
  /** Confirma o pedido da sessão (status CONFIRMED). */
  confirm(sessionId: string): Promise<void>;
  /** Indica se o pedido da sessão já foi confirmado. */
  isConfirmed(sessionId: string): Promise<boolean>;
}

/** Deriva o OrderState do funil a partir do banco (para reidratar após reinício). */
export async function loadOrderStateFromDb(
  repo: FunnelRepository,
  sessionId: string
): Promise<{
  hasPizza: boolean;
  hasBeverage: boolean;
  hasDessert: boolean;
  pizzaName?: string;
  beverageName?: string;
  dessertName?: string;
  orderConfirmed: boolean;
}> {
  const names = await repo.getSelectedNames(sessionId);
  return {
    hasPizza: !!names.pizza,
    hasBeverage: !!names.bebida,
    hasDessert: !!names.sobremesa,
    pizzaName: names.pizza,
    beverageName: names.bebida,
    dessertName: names.sobremesa,
    orderConfirmed: await repo.isConfirmed(sessionId),
  };
}

export const funnelRepository: FunnelRepository = {
  async getSelectedNames(sessionId) {
    const order = await orderService.getOrCreateCart(sessionId);
    const result: { pizza?: string; bebida?: string; sobremesa?: string } = {};
    for (const item of order.items) {
      const type = item.menuItem.type as "pizza" | "bebida" | "sobremesa";
      if (!result[type]) result[type] = item.menuItem.name;
    }
    return result;
  },

  async addItem(sessionId, menuItemId) {
    await orderService.addItemToCart(sessionId, menuItemId, 1);
  },

  async removeItemsOfType(sessionId, type) {
    const order = await orderService.getOrCreateCart(sessionId);
    const ids = order.items
      .filter((i) => i.menuItem.type === type)
      .map((i) => i.id);
    if (ids.length === 0) return;
    await prisma.orderItem.deleteMany({ where: { id: { in: ids } } });
    await orderService.recalculateOrderTotals(order.id);
  },

  async confirm(sessionId) {
    await orderService.finalizeOrder(sessionId);
  },

  async isConfirmed(sessionId) {
    const order = await prisma.order.findFirst({
      where: { sessionId, status: "CONFIRMED" },
      orderBy: { updatedAt: "desc" },
    });
    return !!order;
  },
};
