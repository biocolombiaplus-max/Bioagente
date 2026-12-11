/**
 * Entiende los archivos que envían los clientes: transcribe notas de voz y describe fotos y documentos.
 * El texto se guarda en el mensaje, así:
 *  - el asistente recuerda lo que dijo el audio o mostraba la foto en los siguientes mensajes,
 *  - el equipo lee la transcripción en el panel sin tener que escuchar el audio,
 *  - los clientes con Claude (que no escucha audios) también pueden responder notas de voz.
 */
import { ThinkingLevel } from "@google/genai";
import { aiUsage, db, type Tenant } from "./db.js";
import { generateWithFallback, modelChain, tenantGeminiKey, tenantGeminiKeys } from "./llm/gemini.js";

const MODELS = [...new Set([...(process.env.GEMINI_MEDIA_MODELS ?? "gemini-3.5-flash-lite,gemini-flash-lite-latest,gemini-3.1-flash-lite").split(","), ...modelChain()].map((s) => s.trim()).filter(Boolean))];

const PROMPTS: Record<"audio" | "image" | "pdf", string> = {
  audio: "Transcribe esta nota de voz de WhatsApp palabra por palabra, en su idioma original, con puntuación natural. Devuelve SOLO la transcripción. Si no se entiende o no hay voz, responde exactamente: (audio sin voz clara)",
  image: "Describe en una o dos frases, de forma concreta y útil para atender a este cliente, lo que muestra esta foto que envió por WhatsApp: si es un producto, tipo, color, material, estilo y cualquier texto o precio visible; si es un comprobante de pago, entidad, monto, fecha y referencia; si es una orden médica o fórmula, los exámenes o medicamentos que se leen; si es un documento, de qué se trata. No inventes lo que no se ve. Devuelve SOLO la descripción.",
  pdf: "Resume en una o dos frases qué es este documento y sus datos clave (por ejemplo: exámenes solicitados, montos, fechas, nombres de productos). Devuelve SOLO el resumen.",
};

export const mediaKind = (mime: string): "audio" | "image" | "pdf" | null =>
  mime.startsWith("audio/") ? "audio" : /^image\/(jpeg|png|webp|heic|heif)/.test(mime) ? "image" : mime.startsWith("application/pdf") ? "pdf" : null;

/** Devuelve la transcripción o descripción del archivo (o null si no se pudo). */
export async function understandMedia(t: Tenant, file: { data: Buffer; mimeType: string }): Promise<string | null> {
  const mime = file.mimeType.split(";")[0].trim().toLowerCase();
  const kind = mediaKind(mime);
  if (!kind || (!process.env.GEMINI_API_KEY && !tenantGeminiKey(t))) return null;
  try {
    const res = await generateWithFallback(MODELS, (model) => ({
      model,
      contents: [{ role: "user", parts: [{ inlineData: { mimeType: mime === "audio/mp3" ? "audio/mpeg" : mime, data: file.data.toString("base64") } }, { text: PROMPTS[kind] }] }],
      config: { temperature: 0.1, maxOutputTokens: 700, ...(/gemini-([3-9]|\d{2})/.test(model) && { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }) },
    }), tenantGeminiKeys(t));
    const um = res.usageMetadata;
    if (um) aiUsage.add(t.id, "gemini", um.promptTokenCount ?? 0, (um.candidatesTokenCount ?? 0) + (um.thoughtsTokenCount ?? 0));
    const out = (res.text ?? "").trim().replace(/\s+\n/g, "\n").slice(0, 1500);
    return out || null;
  } catch (e) {
    console.warn(`[${t.id}] no se pudo interpretar el archivo (${kind}):`, (e as Error).message);
    return null;
  }
}

/** Guarda la transcripción / descripción junto al mensaje: "[Nota de voz] 🎙️ «…»", "[Imagen enviada] 🖼️ (…)". */
export function saveUnderstanding(waMessageId: string, mime: string, text: string): void {
  const kind = mediaKind(mime.split(";")[0].trim().toLowerCase());
  const row = db.prepare("SELECT id, body FROM messages WHERE wa_message_id = ?").get(waMessageId) as { id: number; body: string } | undefined;
  if (!row || /🎙️|🖼️|📄 \(/.test(row.body)) return;
  const extra = kind === "audio" ? `🎙️ «${text}»` : kind === "image" ? `🖼️ (${text})` : `📄 (${text})`;
  db.prepare("UPDATE messages SET body = ? WHERE id = ?").run(`${row.body} ${extra}`.slice(0, 4000), row.id);
}
