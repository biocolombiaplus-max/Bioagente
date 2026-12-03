import type { Contact, Tenant } from "../db.js";
import type { TurnState } from "../tools.js";

/** Historial neutral: lo traduce cada proveedor (Gemini, Claude) a su formato. */
export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

export interface Attachment {
  data: Buffer;
  mimeType: string; // image/jpeg | image/png | image/webp | application/pdf ...
}

export interface ProviderInput {
  tenant: Tenant;
  contact: Contact;
  system: string;      // prompt estable del cliente
  turnContext: string; // fecha/hora y estado del contacto
  history: ChatTurn[]; // empieza por "user"
  attachments?: Attachment[]; // fotos, PDF o notas de voz que el usuario acaba de enviar (máx. 4)
  state: TurnState;
}

/** Devuelve el texto final a enviar (o null si no hay nada que enviar). */
export type Provider = (input: ProviderInput) => Promise<string | null>;

export const MAX_TOOL_ROUNDS = 6;
export const SAFE_FALLBACK =
  "Disculpa, no puedo ayudarte con eso por este medio. Si quieres, te comunico con una persona del equipo.";
