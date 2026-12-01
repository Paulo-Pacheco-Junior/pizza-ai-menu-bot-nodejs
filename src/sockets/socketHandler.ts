import { Server, Socket } from "socket.io";
import { Sender } from "@prisma/client";
import { getMessagesBySessionId, saveMessage } from "@/services/messageService";
import {
  handleCustomResponse,
  getCachedMenu,
  responseMentionsOnlyMenu,
  VALIDATION_FALLBACK_MESSAGE,
} from "../services/chatService";
import { sessionManager } from "../services/sessionManager";
import { idempotencyService } from "../services/idempotencyService";
import { funnelRepository, loadOrderStateFromDb } from "../services/orderFunnelRepository";

interface MessagePayload {
  messageId?: string;
  content: string;
  sessionId?: string;
}

const RESPONSE_TIMEOUT_MS = 25_000; // < timeout do cliente (30s);
const FALLBACK_MESSAGE =
  "Desculpe, estou com uma demora para responder. Pode repetir sua mensagem, por favor?";

async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMessage: string,
  timeoutMs = RESPONSE_TIMEOUT_MS
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;

  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(timeoutMessage)),
      timeoutMs
    );
  });

  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timeoutId!);
  }
}

// Tipagem correta para Socket.IO ACK: callback(error, data)
type MessageAck = (error: Error | null, response?: string) => void;

export function setupSocket(io: Server, geminiApiKey: string) {
  io.on("connection", (socket: Socket) => {
    const handshakeSessionId =
      (socket.handshake.auth?.sessionId as string) || socket.id;
    // Sala por sessão: recebe `cart:updated` da própria sessão.
    void socket.join(handshakeSessionId);

    // Hidrata o cliente com o histórico prévio sem bloquear o registro do handler
    // de "message" (antes, um await aqui atrasava/impedia o handler de existir).
    void getMessagesBySessionId(handshakeSessionId)
      .then((history) => {
        if (history.length > 0) socket.emit("history", history);
      })
      .catch((error) => console.error("[Socket] Falha ao carregar histórico:", error));

    socket.on(
      "message",
      async (data: string | MessagePayload, ack?: MessageAck) => {
        const reply = (msg: string) => {
          if (typeof ack === "function") {
            // ACK nativo do Socket.IO: (error, data)
            ack(null, msg);
          } else {
            // Fallback para clientes legados sem ACK
            socket.emit("response", msg);
          }
        };

        const replyError = (err: Error) => {
          if (typeof ack === "function") {
            ack(err);
          } else {
            socket.emit("response", "Desculpe, houve um erro. Tente novamente.");
          }
        };

        let content = "";
        let currentSessionId = handshakeSessionId;
        let messageId: string | undefined;

        if (typeof data === "string") {
          content = data;
        } else if (data && typeof data === "object") {
          content = data.content;
          messageId = data.messageId;
          if (data.sessionId) {
            currentSessionId = data.sessionId;
          }
        }

        if (!content || typeof content !== "string" || content.trim().length === 0) {
          return reply("Mensagem inválida.");
        }

        // 1. IDEMPOTÊNCIA: Se já foi respondida recentemente, devolve a mesma resposta
        if (messageId && idempotencyService.isProcessed(messageId)) {
          return reply(idempotencyService.getResponse(messageId)!);
        }

        // 2. DEDUPLICAÇÃO EM VOO: reenvio durante processamento espera o resultado
        // da execução original (que continua mesmo após timeout) em vez de ser ignorado.
        if (messageId && !idempotencyService.startProcessing(messageId)) {
          const deadline = Date.now() + RESPONSE_TIMEOUT_MS;
          while (Date.now() < deadline) {
            if (idempotencyService.isProcessed(messageId)) {
              return reply(idempotencyService.getResponse(messageId)!);
            }
            if (!idempotencyService.isInFlight(messageId)) break;
            await new Promise((r) => setTimeout(r, 250));
          }
          if (idempotencyService.isProcessed(messageId)) {
            return reply(idempotencyService.getResponse(messageId)!);
          }
          return replyError(new Error("Falha ao gerar resposta do assistente."));
        }

        const session = await sessionManager.getOrCreateSession(
          currentSessionId,
          geminiApiKey,
          () => loadOrderStateFromDb(funnelRepository, currentSessionId)
        );

        void saveMessage(content, Sender.user, currentSessionId).catch((error) => {
          console.error("[MessageService] Falha ao salvar mensagem:", error);
        });

        // Executa sem timeout próprio: se o Gemini demorar mais que o deadline do
        // cliente, a resposta ainda é salva e cacheada para o reenvio com o mesmo messageId.
        const work = (async () => {
          try {
            const customResponse = await handleCustomResponse(content, session.orderState, {
              sessionId: currentSessionId,
              repository: funnelRepository,
            });
            let botResponse: string;
            if (customResponse) {
              botResponse = customResponse;
            } else {
              const raw = (await session.chat.sendMessage(content)).response.text();
              const menu = await getCachedMenu();
              botResponse = responseMentionsOnlyMenu(raw, menu)
                ? raw
                : VALIDATION_FALLBACK_MESSAGE;
            }

            if (messageId) idempotencyService.finishProcessing(messageId, botResponse);

            void saveMessage(botResponse, Sender.bot, currentSessionId).catch((error) => {
              console.error("[MessageService] Falha ao salvar resposta:", error);
            });
            return botResponse;
          } catch (error) {
            if (messageId) idempotencyService.cancelProcessing(messageId);
            throw error;
          }
        })();

        try {
          reply(
            await withTimeout(
              work,
              "O atendimento demorou para responder. Por favor, tente novamente."
            )
          );
        } catch (error) {
          work.catch(() => undefined);
          console.error("[Gemini] Erro ao gerar resposta:", error);
          // Fallback fixo: o cliente recebe uma resposta normal, sem spinner infinito.
          reply(FALLBACK_MESSAGE);
        }
      }
    );
  });
}
