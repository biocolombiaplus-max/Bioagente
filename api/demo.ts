/**
 * Función de Vercel: demo en vivo de la landing con Gemini (POST /api/demo).
 * Necesita la variable GEMINI_API_KEY en Vercel. Protecciones:
 * - solo acepta peticiones desde el mismo dominio (o DEMO_ALLOWED_ORIGINS),
 * - límite de mensajes por IP y por día (por instancia),
 * - historial y longitud de mensajes acotados.
 * Pon también un tope de gasto en Google AI Studio / Google Cloud Billing.
 */
import { demoReply } from "../src/demo.js";

const PER_IP_HOUR = Number(process.env.DEMO_PER_IP_HOUR ?? 25);
const DAILY = Number(process.env.DEMO_DAILY_LIMIT ?? 600);
const hits = new Map<string, number[]>();
let day = "", count = 0;

function allowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return false;
  try {
    const o = new URL(origin);
    if (host && o.host === host) return true;
    const extra = (process.env.DEMO_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return extra.includes(o.origin);
  } catch {
    return false;
  }
}

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: "Demo en vivo no configurada" });
  if (!allowedOrigin(req.headers.origin, req.headers["x-forwarded-host"] ?? req.headers.host)) {
    return res.status(403).json({ error: "Origen no permitido" });
  }

  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || "?";
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) (day = today), (count = 0);
  if (recent.length >= PER_IP_HOUR || count >= DAILY) {
    return res.status(429).json({ error: "Llegaste al límite de la demo. ¡Escríbenos por WhatsApp y te la mostramos completa!" });
  }
  recent.push(now);
  hits.set(ip, recent);
  count++;

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {};
  try {
    const reply = await demoReply(String(body.sector ?? ""), body.messages, process.env.AGENCY_NAME || "BioMarketing", typeof body.country === "string" ? body.country.slice(0, 20) : undefined);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ reply });
  } catch (e) {
    const status = (e as { status?: number }).status === 400 ? 400 : 503;
    return res.status(status).json({ error: status === 400 ? "Solicitud inválida" : "La demo está muy solicitada, intenta de nuevo en un momento." });
  }
}
