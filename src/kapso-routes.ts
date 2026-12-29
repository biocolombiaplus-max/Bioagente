import express from "express";
import { site } from "./agency.js";
import { tenants } from "./db.js";
import {
  checkConnection, checkReturn, diagnoseKapso, createSetupLink, isKapso, KapsoError, kapsoEnabled, linkNumber, setOwnKey, type ConnectionMode,
} from "./kapso.js";
import { wa } from "./whatsapp.js";

export { verifyKapsoSignature } from "./kapso.js";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const ERRORS: Record<string, string> = {
  facebook_auth_failed: "Se canceló el inicio de sesión con Facebook.",
  phone_verification_failed: "No se pudo verificar el número de teléfono.",
  waba_limit_reached: "Tu cuenta de Facebook tiene demasiadas cuentas de WhatsApp Business.",
  token_exchange_failed: "Facebook no completó la autorización.",
  link_expired: "El enlace venció (dura 30 días).",
  already_used: "Este enlace ya se usó.",
};

/** Página de resultado que ve el cliente al terminar la conexión. */
function page(ok: boolean, title: string, text: string, extra = "") {
  const s = site.get();
  const wa = `https://wa.me/${s.agency_whatsapp}?text=${encodeURIComponent(ok ? "¡Hola! 👋 Ya conecté mi WhatsApp al asistente ✅" : "Hola 👋 Tuve un problema conectando mi WhatsApp, ¿me ayudas?")}`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · Bioagente</title><link rel="icon" href="/assets/favicon-32.png"><link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@500;700;800&display=swap" rel="stylesheet">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;font:16px/1.55 "Plus Jakarta Sans",system-ui,sans-serif;color:#0f1d18;background:radial-gradient(700px 420px at 50% -10%,rgba(37,211,102,.32),transparent 65%),#04110d}
.c{width:min(460px,100%);background:#fff;border-radius:26px;padding:32px 24px;text-align:center;box-shadow:0 40px 100px -30px rgba(0,0,0,.7)}
.i{width:84px;height:84px;border-radius:28px;display:grid;place-items:center;font-size:2.3rem;margin:0 auto 1rem;background:${ok ? "linear-gradient(135deg,#25d366,#0e9f6e)" : "#fde8e8"};color:#fff}
h1{font-size:1.5rem;letter-spacing:-.02em;margin:.2rem 0}p{color:#62736d;margin:.4rem 0 1.2rem}.n{font-weight:800;font-size:1.2rem;color:#0f1d18;background:#e3f7ee;border-radius:14px;padding:.6rem;margin:0 0 1rem}
a{display:block;background:#25d366;color:#04210f;font-weight:800;text-decoration:none;border-radius:14px;padding:.9rem}.b{font-size:.8rem;color:#62736d;margin-top:1rem}</style></head>
<body><div class="c"><div class="i">${ok ? "✓" : "!"}</div><h1>${esc(title)}</h1>${extra}<p>${text}</p><a href="${esc(wa)}">💬 ${ok ? "Avisar a mi asesor" : "Pedir ayuda por WhatsApp"}</a><div class="b">${esc(s.agency_name)} · Bioagente</div></div></body></html>`;
}

export const kapsoPublic = express.Router();
kapsoPublic.get("/kapso/:ref/listo", async (req, res) => {
  const [tenantId, sig] = String(req.params.ref).split(".");
  if (!tenantId || !sig || !checkReturn(tenantId, sig) || !tenants.get(tenantId)) return res.status(400).type("html").send(page(false, "Enlace no válido", "Pide a tu asesor un enlace nuevo."));
  try {
    const id = String(req.query.phone_number_id ?? "");
    const n = id ? await linkNumber(tenantId, id) : await checkConnection(tenantId);
    if (!n) throw new Error("No encontramos el número conectado todavía");
    console.log(`[kapso] ${tenantId} conectó ${n.phone ?? id} (coexistencia: ${n.coexistence})`);
    res.type("html").send(page(true, "¡WhatsApp conectado!", n.coexistence
      ? "Tu asistente ya puede responder. Puedes seguir usando WhatsApp Business en tu celular como siempre: cuando respondas tú, el asistente le cede ese chat."
      : "Tu asistente ya puede responder los mensajes de este número.", n.phone ? `<div class="n">${esc(n.phone)}</div>` : ""));
  } catch (e) {
    console.error(`[kapso] error al vincular ${tenantId}:`, (e as Error).message);
    res.type("html").send(page(false, "Casi listo", "Tu número quedó conectado en Meta, pero falta un paso de nuestro lado. Avísale a tu asesor y lo terminamos en un minuto."));
  }
});
kapsoPublic.get("/kapso/:ref/error", (req, res) => {
  const code = String(req.query.error_code ?? "");
  res.type("html").send(page(false, "No se completó la conexión", `${esc(ERRORS[code] ?? "Algo falló durante la conexión.")} Puedes intentarlo de nuevo con el mismo enlace o pedirle uno nuevo a tu asesor.`));
});

/** Rutas del superadministrador (dentro de /api/agency). */
export const kapsoAdmin = express.Router();
const fail = (res: express.Response, e: unknown) => res.status(e instanceof KapsoError ? 502 : 400).json({ error: (e as Error).message });

kapsoAdmin.get("/kapso/status", (_req, res) => res.json({ enabled: kapsoEnabled() }));
kapsoAdmin.post("/clients/:id/kapso/link", async (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  const mode = (["coexistence", "dedicated", "both"].includes(req.body?.mode) ? req.body.mode : "coexistence") as ConnectionMode;
  const metaBilling = req.body?.meta_billing === "partner_managed" ? "partner_managed" : "customer_managed";
  try {
    res.json(await createSetupLink(t.id, { mode, metaBilling }));
  } catch (e) {
    fail(res, e);
  }
});
kapsoAdmin.post("/clients/:id/kapso/check", async (req, res) => {
  try {
    const pid = String(req.body?.phone_number_id ?? "").replace(/\D/g, "");
    const n = pid ? await linkNumber(req.params.id, pid, true) : await checkConnection(req.params.id);
    if (!n) return res.json({ connected: false });
    const t = tenants.get(req.params.id)!;
    let infoError: string | undefined;
    const info = await wa.phoneInfo(t).catch((e) => { infoError = (e as Error).message.slice(0, 200); return null; });
    const diag = await diagnoseKapso(t).catch(() => ({ notes: [] as string[], deliveries: null }));
    const sw = (n as { switched_from?: string }).switched_from;
    if (sw) diag.notes.unshift(`🔧 El número tenía un registro viejo en Kapso (${sw}) que ya no funciona. Se cambió al registro nuevo (${t.phone_number_id}), que Meta sí reconoce.`);
    if (infoError) diag.notes.unshift(/does not exist|missing permissions|\(#100\)|code":100/i.test(infoError)
      ? "❌ Meta ya no le da acceso a Kapso sobre este número: la conexión quedó a medias o se perdió (otra conexión tomó el número, se quitó la app de Kapso en Meta o el registro no terminó). Así Meta no le entrega los mensajes. Solución: «Enviar enlace nuevo (reconectar)» y que el cliente lo haga desde un COMPUTADOR, escaneando el código QR con WhatsApp Business."
      : "❌ Kapso no deja consultar el número en Meta: " + infoError);
    res.json({ connected: true, ...n, info, notes: diag.notes, deliveries: diag.deliveries });
  } catch (e) {
    fail(res, e);
  }
});
/** Clave propia de Kapso del cliente (cuando usa su propia cuenta gratis). Vacía = usar la de la agencia. */
kapsoAdmin.put("/clients/:id/kapso/key", (req, res) => {
  const t = tenants.get(req.params.id);
  if (!t) return res.status(404).json({ error: "Cliente no encontrado" });
  if (isKapso(t) && t.phone_number_id) return res.status(409).json({ error: "Desconecta el número antes de cambiar la cuenta de Kapso" });
  setOwnKey(t.id, String(req.body?.key ?? "").trim() || null);
  res.json({ ok: true });
});
