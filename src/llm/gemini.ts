import { GoogleGenAI, ThinkingLevel, type Content, type Part } from "@google/genai";
import { config } from "../config.js";
import { runTool, tools } from "../tools.js";
import { MAX_TOOL_ROUNDS, SAFE_FALLBACK, type Provider } from "./types.js";

let client: GoogleGenAI | undefined;
function gemini(): GoogleGenAI {
  if (!client) {
    if (!process.env.GEMINI_API_KEY) throw new Error("Falta GEMINI_API_KEY (créala en aistudio.google.com/apikey)");
    client = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      ...(process.env.GEMINI_API_BASE && { httpOptions: { baseUrl: process.env.GEMINI_API_BASE } }),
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

export const geminiProvider: Provider = async ({ tenant, system, turnContext, history, attachment, state }) => {
  const model = tenant.model || config.geminiModel;

  const contents: Content[] = history.map((h) => ({
    role: h.role === "user" ? "user" : "model",
    parts: [{ text: h.text }],
  }));

  // Imagen/PDF y contexto del turno van en el último mensaje del usuario
  const last = contents[contents.length - 1];
  if (attachment && /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/.test(attachment.mimeType)) {
    last.parts!.unshift({ inlineData: { mimeType: attachment.mimeType, data: attachment.data.toString("base64") } });
  }
  last.parts!.push({ text: `\n[Contexto del sistema, no visible para el usuario]\n${turnContext}` });

  const effort = tenant.effort ?? config.defaultEffort;
  // thinkingLevel solo existe en modelos Gemini 3 o superiores
  const supportsLevel = /gemini-([3-9]|\d{2})/.test(model) || /latest/.test(model);

  for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
    const res = await gemini().models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: system,
        tools: [{ functionDeclarations }],
        maxOutputTokens: 8192,
        ...(supportsLevel && { thinkingConfig: { thinkingLevel: LEVELS[effort] ?? ThinkingLevel.LOW } }),
      },
    });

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
      return text || null;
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
