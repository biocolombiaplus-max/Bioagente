import "dotenv/config";

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Falta la variable de entorno ${name} (revisa tu archivo .env)`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  publicUrl: process.env.PUBLIC_URL ?? "http://localhost:3000",

  // Meta / WhatsApp Cloud API (una sola App de Meta para toda la agencia)
  // Opcionales al inicio: sin ellas el servidor arranca (panel, landing) pero el webhook de WhatsApp queda desactivado
  metaAppSecret: (process.env.META_APP_SECRET ?? "").trim(),
  webhookVerifyToken: (process.env.WEBHOOK_VERIFY_TOKEN ?? "").trim(),
  // Landing pública (para los enlaces de referido de las vendedoras)
  landingUrl: (process.env.LANDING_URL ?? "https://bioagente.vercel.app").replace(/\/+$/, ""),
  // Registro integrado de Meta (Embedded Signup) para Proveedores de tecnología
  metaAppId: (process.env.META_APP_ID ?? "").trim(),
  metaEsConfigId: (process.env.META_ES_CONFIG_ID ?? "").trim(),
  // Kapso (proveedor de tecnología de Meta): conexión de números con coexistencia sin ser Tech Provider
  kapsoApiKey: (process.env.KAPSO_API_KEY ?? "").trim(),
  graphApiVersion: process.env.GRAPH_API_VERSION ?? "v23.0",

  // IA: "gemini" (predeterminado) o "claude". Se puede cambiar por cliente desde el panel.
  aiProvider: process.env.AI_PROVIDER ?? "gemini",
  geminiModel: process.env.GEMINI_MODEL ?? "gemini-3.5-flash",
  // Si el modelo principal está saturado (error 503) se usa el siguiente de esta lista
  geminiFallbackModels: (process.env.GEMINI_FALLBACK_MODELS ?? "gemini-3.5-flash-lite,gemini-3.1-flash-lite")
    .split(",").map((s) => s.trim()).filter(Boolean),
  claudeModel: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
  defaultEffort: (process.env.AI_EFFORT ?? process.env.CLAUDE_EFFORT ?? "low") as "low" | "medium" | "high",

  // Costos de IA para estimar rentabilidad (verifica precios vigentes en la página de precios de Google)
  aiPriceInUsdPerM: Number(process.env.AI_PRICE_IN_USD ?? 1.5),
  aiPriceOutUsdPerM: Number(process.env.AI_PRICE_OUT_USD ?? 9),
  usdToCop: Number(process.env.USD_COP ?? 4000),

  // Seguridad
  adminApiKey: required("ADMIN_API_KEY"),
  // PIN corto para entrar al panel desde el navegador (opcional). Con 5 intentos fallidos se bloquea 15 min.
  adminPin: (process.env.ADMIN_PIN ?? "").trim(),
  // 32 bytes en hex (64 caracteres). Cifra los tokens de Meta de cada cliente en la base de datos.
  masterKey: required("MASTER_KEY"),

  databasePath: process.env.DATABASE_PATH ?? "data/bioagente.db",

  // Comportamiento anti-bloqueo
  debounceMs: Number(process.env.DEBOUNCE_MS ?? 2500), // agrupa mensajes seguidos del mismo contacto
  maxMessagesPerSecondPerNumber: Number(process.env.MAX_MPS ?? 20),
  historyLimit: Number(process.env.HISTORY_LIMIT ?? 30),
};
