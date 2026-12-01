import { config } from "./config.js";
import { messages, type Contact, type Tenant } from "./db.js";
import { claudeProvider } from "./llm/claude.js";
import { geminiProvider } from "./llm/gemini.js";
import type { Attachment, ChatTurn, Provider } from "./llm/types.js";
import { buildSystemPrompt, buildTurnContext } from "./prompt.js";
import type { TurnState } from "./tools.js";

const PROVIDERS: Record<string, Provider> = { gemini: geminiProvider, claude: claudeProvider };

// ---------- Historial de la base de datos -> historial neutral ----------
function buildHistory(contactId: number): ChatTurn[] {
  const rows = messages.recent(contactId, config.historyLimit);
  const out: ChatTurn[] = [];
  for (const r of rows) {
    if (r.sender === "system") continue;
    const role = r.direction === "in" ? "user" : "assistant";
    const text = r.sender === "human" ? `[Mensaje del asesor humano] ${r.body}` : r.body || "(vacío)";
    const last = out[out.length - 1];
    if (last && last.role === role) last.text += "\n" + text;
    else out.push({ role, text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  return out;
}

export interface AgentResult {
  reply: string | null; // texto a enviar (null si ya se envió algo interactivo o no hay nada)
  handedOff: boolean;
}

/**
 * Genera la respuesta del agente para el último mensaje de un contacto.
 * `attachment` opcional: imagen o PDF que el usuario acaba de enviar (orden médica, fórmula, etc.).
 * El proveedor de IA (gemini | claude) se elige por cliente; por defecto AI_PROVIDER.
 */
export async function runAgent(tenant: Tenant, contact: Contact, attachment?: Attachment): Promise<AgentResult> {
  const history = buildHistory(contact.id);
  if (!history.length || history[history.length - 1].role !== "user") return { reply: null, handedOff: false };

  const providerName = tenant.provider || config.aiProvider;
  const provider = PROVIDERS[providerName];
  if (!provider) throw new Error(`Proveedor de IA desconocido: ${providerName}`);

  const state: TurnState = { tenant, contact, sentInteractive: false, handedOff: false };
  const reply = await provider({
    tenant,
    contact,
    system: buildSystemPrompt(tenant),
    turnContext: buildTurnContext(contact),
    history,
    attachment,
    state,
  });
  return { reply, handedOff: state.handedOff };
}
