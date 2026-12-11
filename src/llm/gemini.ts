import { GoogleGenAI, ThinkingLevel, type Content, type Part } from "@google/genai";
import { config } from "../config.js";
import { aiUsage, type Tenant } from "../db.js";
import { decrypt } from "../crypto.js";
import { runTool, tools } from "../tools.js";
import { MAX_TOOL_ROUNDS, SAFE_FALLBACK, type Provider } from "./types.js";

// Un cliente de Google por clave: la de la agencia (GEMINI_API_KEY) o la propia de cada negocio (su propio cupo)
const clients = new Map<string, GoogleGenAI>();
function gemini(apiKey?: string): GoogleGenAI {
  const key = apiKey || process.env.GEMINI_API_KEY;
  if (!key) throw new Error("Falta GEMINI_API_KEY (créala en aistudio.google.com/apikey)");
  let c = clients.get(key);
  if (!c) {
    c = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        timeout: Number(process.env.GEMINI_TIMEOUT_MS ?? 12_000), // por intento: si se cuelga, reintenta rápido
        ...(process.env.GEMINI_API_BASE && { baseUrl: process.env.GEMINI_API_BASE }),
      },
    });
    clients.set(key, c);
  }
  return c;
}

/**
 * Claves propias del negocio en orden: la principal y luego las de respaldo (cuentas o proyectos de Google distintos).
 * Si no tiene ninguna, la lista queda vacía y se usa la de la agencia (GEMINI_API_KEY).
 */
export function tenantGeminiKeys(t: { gemini_key_enc?: string | null; gemini_backup_enc?: string | null } | Tenant | undefined): string[] {
  const out: string[] = [];
  const main = tenantGeminiKey(t);
  if (main) out.push(main);
  const enc = (t as { gemini_backup_enc?: string | null } | undefined)?.gemini_backup_enc;
  if (enc) { try { for (const k of JSON.parse(decrypt(enc))) if (typeof k === "string" && k && !out.includes(k)) out.push(k); } catch { /* clave maestra cambió */ } }
  return out;
}

/** Clave de Gemini propia principal del negocio (si la tiene); si no, se usa la de la agencia. */
export function tenantGeminiKey(t: { gemini_key_enc?: string | null } | Tenant | undefined): string | undefined {
  const enc = (t as { gemini_key_enc?: string | null } | undefined)?.gemini_key_enc;
  if (!enc) return undefined;
  try { return decrypt(enc); } catch { return undefined; }
}

/**
 * Modelos a intentar en orden: el configurado, los de respaldo y una cadena segura que siempre se agrega
 * (si Google satura un modelo o lo retira para cuentas nuevas, se pasa al siguiente sin dejar de responder).
 */
const SAFE_CHAIN = ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-flash-latest", "gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
export const modelChain = (first?: string | null) => [...new Set([first || config.geminiModel, ...config.geminiFallbackModels, ...SAFE_CHAIN].filter(Boolean))] as string[];

const functionDeclarations = tools.map((t) => ({
  name: t.name,
  description: t.description,
  parametersJsonSchema: t.input_schema,
}));

const LEVELS: Record<string, ThinkingLevel> = {
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

/** Errores transitorios de Google (saturación, límite, timeout): vale la pena reintentar el mismo modelo una vez. */
function isTransient(e: unknown): boolean {
  const status = (e as { status?: number }).status;
  return status === 429 || status === 500 || status === 503 || status === 504 || (e as Error).name === "AbortError" ||
    /timed? ?out|ETIMEDOUT|ECONNRESET|fetch failed/i.test((e as Error).message ?? "");
}
/** La clave en sí es inválida: no tiene sentido probar otros modelos. */
const badKey = (e: unknown) => (e as { status?: number }).status === 401 || /API key not valid|API_KEY_INVALID|API key expired/i.test((e as Error).message ?? "");
// Modelos que Google ya no ofrece a esta clave (404): se saltan por 1 hora para responder más rápido
const dead = new Map<string, number>();

// Claves que se quedaron sin cupo, sin facturación o inválidas: se dejan de últimas por un rato
const cooling = new Map<string, number>();
const keyLevel = (e: unknown) => { const st = (e as { status?: number }).status; return badKey(e) || st === 429 || st === 403; };

/**
 * Genera con la primera clave que funcione: si una clave falla en todos los modelos (sin cupo, sin facturación, inválida),
 * pasa a la siguiente clave de respaldo. Un string o undefined se comporta como antes (una sola clave).
 */
export async function generateWithFallback(models: string[], build: (model: string) => any, apiKey?: string | string[]) {
  const keys = Array.isArray(apiKey) ? (apiKey.length ? apiKey : [undefined]) : [apiKey];
  if (keys.length === 1) return generateWithKey(models, build, keys[0]);
  const now = Date.now();
  const ordered = [...keys.filter((k) => (cooling.get(k!) ?? 0) <= now), ...keys.filter((k) => (cooling.get(k!) ?? 0) > now)];
  let lastErr: unknown;
  for (const [i, key] of ordered.entries()) {
    try {
      const res = await generateWithKey(models, build, key);
      cooling.delete(key!);
      return res;
    } catch (e) {
      lastErr = e;
      if (keyLevel(e)) cooling.set(key!, Date.now() + 15 * 60_000);
      if (i < ordered.length - 1) console.warn(`[gemini] la clave …${String(key).slice(-4)} falló (${(e as { status?: number }).status ?? (e as Error).message}); usando la clave de respaldo`);
    }
  }
  throw lastErr;
}

async function generateWithKey(models: string[], build: (model: string) => any, apiKey?: string) {
  let lastErr: unknown;
  const keyTag = (apiKey || process.env.GEMINI_API_KEY || "").slice(-6);
  for (const model of [...new Set(models)]) {
    if ((dead.get(keyTag + model) ?? 0) > Date.now()) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const t0 = Date.now();
        const res = await gemini(apiKey).models.generateContent(build(model));
        if (process.env.LOG_LATENCY) console.log(`[gemini] ${model} ${Date.now() - t0}ms`);
        return res;
      } catch (e) {
        lastErr = e;
        if (badKey(e)) throw e;
        const status = (e as { status?: number }).status;
        if (status === 404) dead.set(keyTag + model, Date.now() + 3_600_000);
        if (!isTransient(e) || attempt === 1) {
          // 404 (modelo retirado), 400/403 (no disponible o no compatible con esta clave) o saturación persistente → siguiente modelo
          console.warn(`[gemini] ${model} no disponible (${status ?? (e as Error).message}); probando el siguiente modelo`);
          break;
        }
        await new Promise((r) => setTimeout(r, 700));
      }
    }
  }
  throw lastErr;
}

export { toWhatsAppFormat } from "../format.js";
import { toWhatsAppFormat } from "../format.js";

export const geminiProvider: Provider = async ({ tenant, system, turnContext, history, attachments = [], state }) => {
  const model = tenant.model || config.geminiModel;
  const models = modelChain(tenant.model);
  const apiKey = tenantGeminiKeys(tenant);

  const contents: Content[] = history.map((h) => ({
    role: h.role === "user" ? "user" : "model",
    parts: [{ text: h.text }],
  }));

  // Imagen/PDF y contexto del turno van en el último mensaje del usuario
  const last = contents[contents.length - 1];
  for (const a of [...attachments].reverse()) {
    const mime = a.mimeType.split(";")[0].trim().toLowerCase(); // "audio/ogg; codecs=opus" → "audio/ogg"
    if (/^(image\/(jpeg|png|webp|heic|heif)|application\/pdf|audio\/(ogg|mpeg|mp3|mp4|aac|wav|webm|amr|flac))$/.test(mime)) {
      last.parts!.unshift({ inlineData: { mimeType: mime === "audio/mp3" ? "audio/mpeg" : mime, data: a.data.toString("base64") } });
    }
  }
  last.parts!.push({ text: `\n[Contexto del sistema, no visible para el usuario]\n${turnContext}` });

  const effort = tenant.effort ?? config.defaultEffort;

  for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
    const res = await generateWithFallback(models, (m) => ({
      model: m,
      contents,
      config: {
        systemInstruction: system,
        tools: [{ functionDeclarations }],
        maxOutputTokens: 8192,
        // thinkingLevel solo en modelos Gemini 3+ con versión explícita (los alias "latest" pueden no admitirlo)
        ...(/gemini-([3-9]|\d{2})/.test(m) && { thinkingConfig: { thinkingLevel: LEVELS[effort] ?? ThinkingLevel.LOW } }),
      },
    }), apiKey);

    const um = res.usageMetadata;
    aiUsage.add(tenant.id, "gemini", um?.promptTokenCount ?? 0, (um?.candidatesTokenCount ?? 0) + (um?.thoughtsTokenCount ?? 0));

    const candidate = res.candidates?.[0];
    if (!candidate?.content?.parts?.length) {
      // Bloqueado por filtros de seguridad o respuesta vacía
      console.warn(`[${tenant.id}] Gemini sin contenido:`, candidate?.finishReason ?? res.promptFeedback?.blockReason);
      return SAFE_FALLBACK;
    }

    const calls = res.functionCalls ?? [];
    if (!calls.length) {
      const text = candidate.content.parts
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join("")
        .trim();
      return text ? toWhatsAppFormat(text) : null;
    }

    // Se devuelve el turno del modelo SIN modificar (conserva las "thought signatures" que Gemini exige)
    contents.push(candidate.content);
    const responses: Part[] = [];
    for (const call of calls) {
      let response: Record<string, unknown>;
      try {
        response = { result: await runTool(call.name ?? "", call.args ?? {}, state) };
      } catch (e) {
        response = { error: (e as Error).message };
      }
      responses.push({ functionResponse: { id: call.id, name: call.name, response } });
    }
    contents.push({ role: "user", parts: responses });
  }
  return null;
};
