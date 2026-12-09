/**
 * API de Conversiones de Meta (CAPI): envía los eventos también desde el servidor.
 * Así Meta los recibe aunque el navegador bloquee el Píxel (bloqueadores, iPhone), y se
 * deduplican con el Píxel gracias al mismo event_id.
 * Variables: META_PIXEL_ID, META_CAPI_TOKEN y (opcional, solo para pruebas) META_TEST_EVENT_CODE.
 */
import crypto from "node:crypto";
import { pixelId } from "./pixel.js";

const ALLOWED_EVENTS = new Set(["PageView", "ViewContent", "Contact", "Lead", "InitiateCheckout", "PruebaDemo", "Pais"]);
const sha = (v: string) => crypto.createHash("sha256").update(v.trim().toLowerCase()).digest("hex");
const COUNTRY_CODES: Record<string, string> = { colombia: "co", venezuela: "ve", ecuador: "ec", méxico: "mx", mexico: "mx" };

function normalizePhone(raw: string, countryCode: string): string {
  let d = raw.replace(/\D/g, "");
  if (countryCode === "co" && d.length === 10 && d.startsWith("3")) d = "57" + d;
  if (countryCode === "ve" && /^0?4\d{9}$/.test(d)) d = "58" + d.replace(/^0/, "");
  if (countryCode === "ec" && /^0?9\d{8}$/.test(d)) d = "593" + d.replace(/^0/, "");
  if (countryCode === "mx" && d.length === 10) d = "52" + d;
  return d;
}

export interface CapiInput {
  event_name: string;
  event_id: string;
  url: string;
  fbp?: string;
  fbc?: string;
  ip?: string;
  user_agent?: string;
  country?: string; // nombre del país elegido en la landing
  phone?: string;   // solo en Lead (formulario)
  first_name?: string;
  custom?: Record<string, string | number>;
}

export function capiEnabled(): boolean {
  return !!(pixelId() && process.env.META_CAPI_TOKEN);
}

export async function sendCapiEvent(e: CapiInput): Promise<{ ok: boolean; status: number; body?: unknown }> {
  if (!capiEnabled()) return { ok: false, status: 503 };
  if (!ALLOWED_EVENTS.has(e.event_name) || !/^[\w-]{8,64}$/.test(e.event_id)) return { ok: false, status: 400 };

  const cc = COUNTRY_CODES[(e.country ?? "").toLowerCase()] ?? "";
  const user_data: Record<string, unknown> = {
    client_ip_address: e.ip,
    client_user_agent: e.user_agent,
    ...(e.fbp && { fbp: e.fbp }),
    ...(e.fbc && { fbc: e.fbc }),
    ...(cc && { country: [sha(cc)] }),
  };
  if (e.event_name === "Lead") {
    const ph = e.phone ? normalizePhone(e.phone, cc) : "";
    if (ph.length >= 8) user_data.ph = [sha(ph)];
    const fn = (e.first_name ?? "").split(/\s+/)[0];
    if (fn) user_data.fn = [sha(fn)];
  }
  const body = {
    data: [
      {
        event_name: e.event_name,
        event_time: Math.floor(Date.now() / 1000),
        event_id: e.event_id,
        action_source: "website",
        event_source_url: e.url,
        user_data,
        custom_data: e.custom ?? {},
      },
    ],
    ...(process.env.META_TEST_EVENT_CODE && { test_event_code: process.env.META_TEST_EVENT_CODE }),
  };
  const version = process.env.GRAPH_API_VERSION ?? "v23.0";
  const res = await fetch(
    `https://graph.facebook.com/${version}/${pixelId()}/events?access_token=${encodeURIComponent(process.env.META_CAPI_TOKEN!)}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) },
  );
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => undefined) };
}

/** Datos del evento a partir de la petición del navegador (solo campos permitidos). */
export function capiInputFrom(body: any, ip: string, userAgent: string): CapiInput {
  const s = (v: unknown, n = 200) => (typeof v === "string" ? v.slice(0, n) : undefined);
  const custom: Record<string, string | number> = {};
  if (body?.custom && typeof body.custom === "object") {
    for (const [k, v] of Object.entries(body.custom).slice(0, 8)) {
      if (/^[a-z_]{1,30}$/.test(k) && (typeof v === "string" || typeof v === "number")) custom[k] = typeof v === "string" ? v.slice(0, 80) : v;
    }
  }
  return {
    event_name: s(body?.event_name, 40) ?? "",
    event_id: s(body?.event_id, 64) ?? "",
    url: s(body?.url, 500) ?? "",
    fbp: s(body?.fbp, 120),
    fbc: s(body?.fbc, 200),
    country: s(body?.country, 40),
    phone: s(body?.phone, 30),
    first_name: s(body?.first_name, 60),
    ip,
    user_agent: userAgent.slice(0, 400),
    custom,
  };
}
