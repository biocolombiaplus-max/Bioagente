/** Función de Vercel: API de Conversiones de Meta (POST /api/capi). Ver src/capi.ts. */
import { capiEnabled, capiInputFrom, sendCapiEvent } from "../src/capi.js";

const hits = new Map<string, number[]>();

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "Método no permitido" });
  if (!capiEnabled()) return res.status(204).end();
  const origin = String(req.headers.origin ?? "");
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "");
  try { if (new URL(origin).host !== host) return res.status(403).end(); } catch { return res.status(403).end(); }

  const ip = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 30) return res.status(429).end();
  recent.push(now);
  hits.set(ip, recent);

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {};
  try {
    const r = await sendCapiEvent(capiInputFrom(body, ip, String(req.headers["user-agent"] ?? "")));
    return res.status(r.ok ? 200 : r.status === 400 ? 400 : 502).json({ ok: r.ok });
  } catch {
    return res.status(502).json({ ok: false });
  }
}
