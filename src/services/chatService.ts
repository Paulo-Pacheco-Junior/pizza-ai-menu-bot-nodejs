import { GoogleGenerativeAI } from "@google/generative-ai";
import { prisma } from "../prisma/client";
import { MenuItem } from "@prisma/client";
import { pizzaAssistantPrompt } from "./pizzaAssistantPrompt";
import type { FunnelRepository } from "./orderFunnelRepository";

export interface OrderState {
  hasPizza: boolean;
  hasBeverage: boolean;
  hasDessert: boolean;
  beverageDeclined?: boolean;
  dessertDeclined?: boolean;
  /** Nomes dos itens escolhidos (para resumo e troca de sabor). */
  pizzaName?: string;
  beverageName?: string;
  dessertName?: string;
  /** Pedido já confirmado e enviado ao forno. Novo item reabre o pedido. */
  orderConfirmed?: boolean;
}

const SUMMARY_REGEX = /\b(qual|quais)\b.*\bpedido\b|\bmeu\s+pedido\b/i;

const JA_ESCOLHI_REGEX = /\bj[áa]\s+(escolhi|pedi|falei|disse|tinha)\b/i;
// Pedido de pizza com sabor: "quero/pode ser/de/com ... pizza" ou "pizza de X".
const PIZZA_REQUEST_REGEX =
  /\b(quero|pode ser|queria|manda|me v[êe]|vou querer)\b.*\bpizza\b|\bpizza\s+(de|com)\s+\S+/i;

const CONFIRM_REGEX =
  /^\s*(s|sim|pode|pode sim|pode finalizar|pode fechar|confirmo|confirma|fecha|fechar|fecho|finaliza|finalizar|ok|certo|isso|beleza|blz|perfeito)\b/i;

export const ORDER_CONFIRMED_MESSAGE =
  "Perfeito! Seu pedido foi anotado com sucesso e já vai para o forno. Obrigado pela preferência e bom apetite!";

export const ORDER_ALREADY_CONFIRMED_MESSAGE =
  "Seu pedido já foi registrado e está no forno! Se quiser acrescentar algo, é só me dizer.";

export const CLOSING_MESSAGE =
  "Tudo bem, agradeço o contato! Quando quiser, estou à disposição no cardápio. Tenha um ótimo dia!";

let cachedMenuItems: MenuItem[] | null = null;
let lastCacheTime = 0;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutos

export async function getCachedMenu(): Promise<MenuItem[]> {
  const now = Date.now();
  if (!cachedMenuItems || now - lastCacheTime > CACHE_TTL_MS) {
    try {
      cachedMenuItems = await prisma.menuItem.findMany();
      lastCacheTime = now;
    } catch (err) {
      console.error("[chatService] Erro ao carregar cardápio do banco:", err);
      if (!cachedMenuItems) cachedMenuItems = [];
    }
  }
  return cachedMenuItems;
}

// Captura o nome logo após uma palavra de categoria (ex.: "pizza de X", "bebida X").
// Só captura quando há "de/com/da/do" (padrão de nome de produto), evitando
// falsos positivos com adjetivos ("bebida gelada", "pizza quentinha").
const PRODUCT_MENTION_REGEX =
  /\b(?:pizza|pizzas|bebida|bebidas|sobremesa|sobremesas|refrigerante|suco|doce)\s+(?:de|com|da|do)\s+([\p{L}\p{N}][\p{L}\p{N}\- ]{1,40}?)(?=[.,!?;:\n]|\s+(?:e|ou|com|bem|por|para|mais)\b|$)/giu;

/**
 * Valida a resposta do Gemini: retorna false se ela citar um produto
 * (após palavra de categoria) que não existe no cardápio real.
 */
export function responseMentionsOnlyMenu(response: string, items: MenuItem[]): boolean {
  const menuNames = items.map((i) => i.name.toLowerCase());
  const menuTokens = new Set(
    menuNames.flatMap((n) => n.split(/[^\p{L}\p{N}]+/u)).filter((t) => t.length > 2)
  );

  for (const match of response.matchAll(PRODUCT_MENTION_REGEX)) {
    const mentioned = match[1].trim().toLowerCase();
    const words = mentioned.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 2);
    if (words.length === 0) continue;
    const known = words.some((w) => menuTokens.has(w)) ||
      menuNames.some((n) => mentioned.includes(n));
    if (!known) return false;
  }
  return true;
}

export const VALIDATION_FALLBACK_MESSAGE =
  "Desculpe, não tenho essa opção no momento. Posso te mostrar o cardápio com o que temos disponível?";

/** Lista o cardápio real (banco) para o system prompt, por tipo. */
export function buildMenuPromptSection(items: MenuItem[]): string {
  const section = (type: string, label: string) => {
    const list = items
      .filter((i) => i.type === type)
      .map((i) => `- ${i.name}: ${i.description ?? ""}`)
      .join("\n");
    return `${label}:\n${list || "- (nenhum item cadastrado)"}`;
  };
  return [
    "CARDÁPIO OFICIAL (única fonte permitida):",
    section("pizza", "Pizzas"),
    section("bebida", "Bebidas"),
    section("sobremesa", "Sobremesas"),
  ].join("\n\n");
}

export function createChat(apiKey: string, menuItems: MenuItem[] = []) {
  const genAI = new GoogleGenerativeAI(apiKey);

  const model = genAI.getGenerativeModel({
    model: "gemini-3.5-flash-lite",
    systemInstruction: `${pizzaAssistantPrompt}\n\n${buildMenuPromptSection(menuItems)}`,
  });

  return model.startChat({
    history: [],
    generationConfig: { maxOutputTokens: 1000 },
  });
}

const QUESTION_REGEX =
  /\?|^\s*(qual|quais|quanto|quantos|como|que |o que|tem |têm|tém|vocês têm|vcs tem|de que\b|do que\b|serve|vem )/i;
const DETAIL_REGEX =
  /\b(ingredientes?|tamanho|grande|média|media|pequena|borda|meio a meio|meia|sem cebola|observa|troca|sabores|cardápio|cardapio)\b/i;
const REFUSAL_REGEX = /\b(não|nao|sem|dispenso)\b/i;

// Palavras genéricas que não identificam um item sozinhas.
const NAME_STOPWORDS = new Set(["pizza", "de", "da", "do", "com", "e", "o", "a"]);

/**
 * Casa o item quando a mensagem cita o nome inteiro OU qualquer token
 * distintivo do nome (ex.: "calabresa" -> "Pizza de Calabresa", "coca" -> "Coca-Cola").
 * Casamento por palavra inteira, para evitar falsos positivos em substrings.
 */
function mentionsItem(lowerMessage: string, itemName: string): boolean {
  const fullName = itemName.toLowerCase();
  if (lowerMessage.includes(fullName)) return true;

  // Compara pelo radical (sem "s" final): "queijo" casa "queijos".
  const stem = (w: string) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w);
  const tokens = fullName
    .split(/[\s\-]+/)
    .filter((t) => t.length > 2 && !NAME_STOPWORDS.has(t))
    .map(stem);
  const words = new Set(lowerMessage.split(/[^\p{L}\p{N}]+/u).map(stem));
  return tokens.some((t) => words.has(t) || [...words].some((w) => withinOneEdit(w, t)));
}

/** true se `a` e `b` diferem em no máximo 1 edição (inserção, remoção ou troca). */
function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a.length < 5) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** Resumo fixo do pedido a partir do estado real (sem Gemini). */
export function buildOrderSummary(state: OrderState): string {
  const parts: string[] = [];
  if (state.pizzaName) parts.push(`uma pizza ${state.pizzaName}`);
  if (state.beverageName) parts.push(`uma ${state.beverageName}`);
  if (state.dessertName) parts.push(`uma sobremesa ${state.dessertName}`);
  if (parts.length === 0) {
    return "Seu pedido ainda está vazio. Qual pizza você quer hoje?";
  }
  if (state.orderConfirmed) {
    return `Seu pedido já foi registrado e está no forno: ${parts.join(", ")}.`;
  }
  return `Seu pedido até agora: ${parts.join(", ")}. Posso fechar seu pedido?`;
}

/**
 * Upsell determinístico do funil pizza -> bebida -> sobremesa -> finalizar.
 *
 * Retorna string SOMENTE em aceite claro de item (mensagem menciona item do
 * cardápio, não é pergunta, detalhe nem recusa). Caso contrário retorna null
 * e o Gemini responde.
 *
 * Mutação de `state`: apenas nesse mesmo caso de aceite, marcando
 * hasPizza / hasBeverage / hasDessert do tipo aceito. Perguntas, detalhes,
 * recusas e mensagens sem item nunca alteram o state.
 */
export async function handleCustomResponse(
  content: string,
  state?: OrderState,
  options?: { sessionId: string; repository?: FunnelRepository }
): Promise<string | null> {
  const lower = content.toLowerCase();

  // Resumo do pedido: resposta determinística a partir do estado real.
  if (SUMMARY_REGEX.test(lower) && state) {
    return buildOrderSummary(state);
  }

  if (QUESTION_REGEX.test(lower) || DETAIL_REGEX.test(lower)) return null;

  const allItems = await getCachedMenu();
  const mentions = (type: string) =>
    allItems.filter((i) => i.type === type && mentionsItem(lower, i.name));
  const names = (type: string) =>
    allItems.filter((i) => i.type === type).map((i) => i.name).join(", ");

  const pizza = mentions("pizza").length > 0;
  const bebida = mentions("bebida").length > 0;
  const sobremesa = mentions("sobremesa").length > 0;

  // Recusa: decide pelo estado do funil (vale mesmo citando item, ex.: "não quero Coca-Cola").
  if (REFUSAL_REGEX.test(lower) && !pizza) {
    if (!state) return null;
    if (!state.hasPizza) return CLOSING_MESSAGE; // recusou tudo antes de escolher pizza
    if (state.hasPizza && !state.hasBeverage && !state.beverageDeclined) {
      state.beverageDeclined = true;
      return `Sem problemas! Para finalizar, posso te oferecer uma sobremesa? Temos ${names(
        "sobremesa"
      )}.`;
    }
    if (!state.hasDessert && !state.dessertDeclined) {
      state.dessertDeclined = true;
      return "Sem problemas! Já posso finalizar seu pedido?";
    }
    return null;
  }

  // Já escolhi: o cliente cobra um item que já está no pedido. Não oferece de novo.
  if (JA_ESCOLHI_REGEX.test(lower) && !pizza && !bebida && !sobremesa) {
    if (state?.pizzaName) return `Sim, sua pizza ${state.pizzaName} já está no pedido! Posso fechar?`;
    return `Desculpe, ainda não anotei nenhuma pizza. Qual sabor você prefere? ${names("pizza")}.`;
  }

  // Sabor inexistente: pedido de pizza sem item do cardápio. Avisa e lista os sabores.
  if (PIZZA_REQUEST_REGEX.test(lower) && !pizza && !bebida && !sobremesa) {
    return `Desculpe, esse sabor não temos no cardápio. Os sabores disponíveis são: ${names("pizza")}. Qual você prefere?`;
  }

  // Confirmação final ("pode", "sim", "pode finalizar"): fecha o pedido em vez de
  // delegar ao Gemini, que não conhece o estado do funil.
  if (CONFIRM_REGEX.test(lower) && !pizza && !bebida && !sobremesa) {
    // Já confirmado: não reenvia o pedido.
    if (state?.orderConfirmed) return ORDER_ALREADY_CONFIRMED_MESSAGE;
    // Só fecha com sabor definido; senão pede o sabor.
    if (state?.hasPizza && state.pizzaName) {
      if (options?.repository) await options.repository.confirm(options.sessionId);
      if (state) state.orderConfirmed = true;
      return ORDER_CONFIRMED_MESSAGE;
    }
    if (state?.hasPizza) return `Qual sabor de pizza você prefere? ${names("pizza")}.`;
    return null;
  }

  // Item novo em pedido já confirmado reabre o pedido.
  if ((pizza || bebida || sobremesa) && state?.orderConfirmed) {
    state.orderConfirmed = false;
  }

  // Espelha o aceite no repositório (quando injetado). Não altera a resposta.
  const persist = async (type: "pizza" | "bebida" | "sobremesa", item: MenuItem) => {
    if (!options?.repository) return;
    await options.repository.removeItemsOfType(options.sessionId, type);
    await options.repository.addItem(options.sessionId, item.id);
  };

  // Prioriza o item mais avançado do funil.
  if (sobremesa) {
    await persist("sobremesa", mentions("sobremesa")[0]);
    if (state) {
      state.hasDessert = true;
      state.dessertName = mentions("sobremesa")[0].name;
    }
    return "Excelente escolha! Já posso finalizar seu pedido?";
  }

  if (bebida) {
    const firstTime = !(state?.hasBeverage ?? false);
    await persist("bebida", mentions("bebida")[0]);
    if (state) {
      state.hasBeverage = true;
      state.beverageName = mentions("bebida")[0].name;
    }
    if (firstTime && !(state?.hasDessert ?? false)) {
      return `Perfeito! Para finalizar, posso te oferecer uma sobremesa? Temos ${names(
        "sobremesa"
      )}.`;
    }
    return null;
  }

  if (pizza) {
    const firstTime = !(state?.hasPizza ?? false);
    const pizzaItem = mentions("pizza")[0];
    await persist("pizza", pizzaItem);
    if (state) {
      state.hasPizza = true;
      state.pizzaName = pizzaItem.name; // troca de sabor substitui o anterior
    }
    // Pizza já escolhida: confirma sem reabrir o funil.
    if (!firstTime) {
      return `Anotado! Sua pizza agora é ${pizzaItem.name}. Posso fechar seu pedido?`;
    }
    if (firstTime && !(state?.hasBeverage ?? false)) {
      return `Ótima escolha! Deseja adicionar uma bebida gelada para acompanhar? Temos ${names(
        "bebida"
      )}.`;
    }
    return null;
  }

  return null;
}
