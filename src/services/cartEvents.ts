import type { Server } from "socket.io";

/**
 * Emissor do evento `cart:updated`. O `io` é registrado pelo server.ts; antes
 * disso (ex.: testes) as notificações são no-op.
 */
let io: Server | null = null;

export function registerCartEvents(server: Server): void {
  io = server;
}

/** Avisa os clientes da sessão que o carrinho mudou. */
export function notifyCartUpdated(sessionId: string): void {
  io?.to(sessionId).emit("cart:updated");
}
