import { GoogleGenAI, ThinkingLevel, type Content, type Part } from "@google/genai";
import { config } from "../config.js";
import { aiUsage } from "../db.js";
import { runTool, tools } from "../tools.js";
import { MAX_TOOL_ROUNDS, SAFE_FALLBACK, type Provider } from "./types.js";

let client: GoogleGenAI | undefined;
function gemini(): GoogleGenAI {
  if (!client) {
    if (!process.env.GEMINI_API_KEY) throw new Error("Falta GEMINI_API_KEY (créala en aistudio.google.com/apikey)");
    client = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: {
        timeout: Number(process.env.GEMINI_TIMEOUT_MS ?? 12_000), // por intento: si se cuelga, reintenta rápido
        ...(process.env.GEMINI_API_BASE && { baseUrl: process.env.GEMINI_API_BASE }),
      },
    });
  }
  return client;
}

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

/** Errores transitorios de Google (saturación, límite, timeout): se reintenta con el siguiente modelo. */
function isTransient(e: unknown): boolean {
  const status = (e as { status?: number }).status;
  return status === 429 || status === 500 || status === 503 || status === 504 || (e as Error).name === "AbortError" ||
    /timed? ?out|ETIMEDOUT|ECONNRESET|fetch failed/i.test((e as Error).message ?? "");
}

export async function generateWithFallback(models: string[], build: (model: string) => any) {
  let lastErr: unknown;
  for (const model of [...new Set(models)]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const t0 = Date.now();
        const res = await gemini().models.generateContent(build(model));
        if (process.env.LOG_LATENCY) console.log(`[gemini] ${model} ${Date.now() - t0}ms`);
        return res;
      } catch (e) {
        lastErr = e;
        if (!isTransient(e)) throw e;
        console.warn(`[gemini] ${model} no disponible (${(e as { status?: number }).status ?? (e as Error).message}); reintentando...`);
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

export { toWhatsAppFormat } from "../format.js";
import { toWhatsAppFormat } from "../format.js";

export const geminiProvider: Provider = async ({ tenant, system, turnContext, history, attachments = [], state }) => {
  const model = tenant.model || config.geminiModel;
  const models = [model, ...config.geminiFallbackModels];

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
  // thinkingLevel solo existe en modelos Gemini 3 o superiores
  const supportsLevel = /gemini-([3-9]|\d{2})/.test(model) || /latest/.test(model);

  for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
    const res = await generateWithFallback(models, (m) => ({
      model: m,
      contents,
      config: {
        systemInstruction: system,
        tools: [{ functionDeclarations }],
        maxOutputTokens: 8192,
        ...((supportsLevel || /gemini-([3-9]|\d{2})/.test(m)) && {
          thinkingConfig: { thinkingLevel: LEVELS[effort] ?? ThinkingLevel.LOW },
        }),
      },
    }));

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
