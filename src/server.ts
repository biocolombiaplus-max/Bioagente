import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { admin } from "./admin.js";
import { runBillingCheck, site } from "./agency.js";
import { startLearningScheduler } from "./learning.js";
import { startCrmScheduler } from "./crm.js";
import { startAlertScheduler } from "./labels.js";
import { startConnectionWatch } from "./wa-health.js";
import { UPLOAD_DIR } from "./agency-routes.js";
import { publicRoutes } from "./public.js";
import { intakePublic } from "./intake.js";
import { proposalPublic } from "./proposals.js";
import { config } from "./config.js";
import { verifyMetaSignature } from "./crypto.js";
import { flushPending, processWebhook, recoverPending, startSweep } from "./webhook.js";
import { kapsoPublic, verifyKapsoSignature } from "./kapso-routes.js";
import { withPixel } from "./pixel.js";

const app = express();
app.disable("x-powered-by");

// 1) Verificación del webhook (Meta llama esto una vez al configurarlo)
app.get("/webhook", (req, res) => {
  if (!config.webhookVerifyToken) return res.status(503).send("Falta WEBHOOK_VERIFY_TOKEN en las variables del servidor");
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === config.webhookVerifyToken) {
    return res.status(200).send(String(req.query["hub.challenge"]));
  }
  res.sendStatus(403);
});

// 2b) Eventos reenviados por Kapso (formato de Meta, firmados con nuestra clave derivada de MASTER_KEY)
app.post("/webhook/kapso", express.raw({ type: "*/*", limit: "5mb" }), (req, res) => {
  const raw = req.body as Buffer;
  if (!verifyKapsoSignature(raw, req.header("x-webhook-signature"))) {
    console.warn("[kapso] firma inválida: petición rechazada");
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  let body: unknown;
  try { body = JSON.parse(raw.toString("utf8")); } catch { return; }
  processWebhook(body).catch((e) => console.error("[kapso] error:", e));
});

// 2) Eventos entrantes: se valida la firma de Meta y se responde 200 de inmediato
app.post("/webhook", express.raw({ type: "*/*", limit: "5mb" }), (req, res) => {
  const raw = req.body as Buffer;
  if (!verifyMetaSignature(raw, req.header("x-hub-signature-256"))) {
    console.warn("[webhook] firma inválida: petición rechazada");
    return res.sendStatus(401);
  }
  res.sendStatus(200);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return;
  }
  processWebhook(body).catch((e) => console.error("[webhook] error:", e));
});

// 3) Landing, demo, recibos y contratos (públicos)
app.use(publicRoutes);
app.use(intakePublic);
app.use(proposalPublic);
app.use(kapsoPublic);

// 4) API de administración + paneles
app.use("/api", admin);
const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, "..", "public");
app.use("/panel", express.static(pub));
app.use("/uploads", express.static(UPLOAD_DIR, { maxAge: "7d" }));
app.use("/assets", express.static(path.join(pub, "assets"), { maxAge: "1h" }));
const landingHtml = () =>
  fs.readFileSync(path.join(pub, "landing.html"), "utf8").replaceAll("__SITE_URL__", config.publicUrl.replace(/\/+$/, ""));
app.get("/", (_req, res) => res.type("html").send(withPixel(landingHtml())));
// Landing para laboratorios clínicos (el enlace que se envía a los dueños de laboratorio)
app.get(["/laboratorio", "/laboratorios", "/lab"], (_req, res) => {
  const base = config.publicUrl.replace(/\/+$/, "");
  const hero = site.get().lab_images?.hero;
  const og = hero && hero.startsWith("/uploads/") ? base + hero : base + "/assets/lab/og.jpg";
  res.type("html").send(withPixel(fs.readFileSync(path.join(pub, "laboratorio.html"), "utf8").replaceAll("__SITE_URL__", base).replaceAll("__OG_IMAGE__", og)));
});

// 5) Cobros: suspende agentes con pago vencido (al arrancar y cada hora)
runBillingCheck();
setInterval(runBillingCheck, 60 * 60 * 1000).unref();
// 6) Aprendizaje: cada 48 h el asistente aprende de cómo responde el equipo humano
if (process.env.NODE_ENV !== "test") { startLearningScheduler(); startCrmScheduler(); startAlertScheduler(); startConnectionWatch(); }
// Páginas: app del cliente (estilo WhatsApp), conexión con Meta y páginas legales
const page = (file: string) => (_req: express.Request, res: express.Response) => res.sendFile(path.join(pub, file));
// App del cliente: si la dirección trae la llave (?k=), la página sale ya con el manifest personalizado.
// Así, al "Agregar a inicio" (iPhone o Android), la app instalada abre con sesión aunque no comparta el
// almacenamiento del navegador.
const VALID_KEY = /^bio_[A-Za-z0-9_-]{16,80}$/;
app.get(["/app", "/app/"], (req, res) => {
  const k = String(req.query.k ?? "");
  let html = fs.readFileSync(path.join(pub, "app.html"), "utf8");
  if (VALID_KEY.test(k)) {
    html = html.replace('href="/manifest.webmanifest"', `href="/manifest.webmanifest?k=${k}"`);
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
  }
  res.type("html").send(html);
});
app.get("/conectar", page("conectar.html"));
app.get(["/vendedoras", "/vendedoras/"], page("vendedoras.html"));
app.get(["/formulario", "/formulario/"], page("formulario.html"));
app.get(["/privacidad", "/privacy"], page("privacidad.html"));
app.get(["/terminos", "/terms"], page("terminos.html"));
app.get(["/eliminacion-datos", "/data-deletion"], page("eliminacion-datos.html"));
// Manifest de la app del cliente: si trae su llave (?k=), la app instalada abre ya con sesión (en iPhone la app
// instalada no comparte el almacenamiento de Safari, así que la llave debe ir en la dirección de inicio)
app.get("/manifest.webmanifest", (req, res) => {
  const m = JSON.parse(fs.readFileSync(path.join(pub, "manifest.webmanifest"), "utf8"));
  const k = String(req.query.k ?? "");
  if (VALID_KEY.test(k)) { m.id = "/app"; m.start_url = `/app?k=${k}`; res.set("Cache-Control", "no-store"); }
  res.type("application/manifest+json").send(JSON.stringify(m));
});
app.get("/sw.js", (_req, res) => res.type("application/javascript").set("Service-Worker-Allowed", "/").sendFile(path.join(pub, "sw.js")));

// Acceso fácil al panel de la agencia
app.get(["/admin", "/admin/", "/agencia"], (_req, res) => res.redirect(302, "/panel/agencia.html"));
app.get("/health", (_req, res) => res.json({ ok: true }));

if (!config.metaAppSecret || !config.webhookVerifyToken) {
  console.warn("⚠ Falta META_APP_SECRET o WEBHOOK_VERIFY_TOKEN: el webhook de WhatsApp está desactivado hasta configurarlos.");
}
const server = app.listen(config.port, () => {
  console.log(`BioAgente escuchando en :${config.port}`);
  console.log(`Webhook para Meta: ${config.publicUrl}/webhook`);
  console.log(`Panel: ${config.publicUrl}/panel/`);
});

// Mensajes que llegaron justo antes de un reinicio: se responden al arrancar
if (process.env.NODE_ENV !== "test") setTimeout(() => { try { recoverPending(); } catch (e) { console.error("[arranque] error al recuperar pendientes:", e); } }, 5_000).unref();
if (process.env.NODE_ENV !== "test") startSweep();

// Railway envía SIGTERM antes de reemplazar el servidor: se termina de responder lo pendiente antes de salir
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`[${sig}] terminando respuestas pendientes antes de apagar…`);
    server.close();
    flushPending().finally(() => process.exit(0));
  });
}
