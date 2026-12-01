import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { admin } from "./admin.js";
import { runBillingCheck } from "./agency.js";
import { UPLOAD_DIR } from "./agency-routes.js";
import { publicRoutes } from "./public.js";
import { config } from "./config.js";
import { verifyMetaSignature } from "./crypto.js";
import { processWebhook } from "./webhook.js";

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

// 4) API de administración + paneles
app.use("/api", admin);
const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, "..", "public");
app.use("/panel", express.static(pub));
app.use("/uploads", express.static(UPLOAD_DIR, { maxAge: "7d" }));
app.use("/assets", express.static(path.join(pub, "assets"), { maxAge: "1h" }));
const landingHtml = () =>
  fs.readFileSync(path.join(pub, "landing.html"), "utf8").replaceAll("__SITE_URL__", config.publicUrl.replace(/\/+$/, ""));
app.get("/", (_req, res) => res.type("html").send(landingHtml()));

// 5) Cobros: suspende agentes con pago vencido (al arrancar y cada hora)
runBillingCheck();
setInterval(runBillingCheck, 60 * 60 * 1000).unref();
// Acceso fácil al panel de la agencia
app.get(["/admin", "/admin/", "/agencia"], (_req, res) => res.redirect(302, "/panel/agencia.html"));
app.get("/health", (_req, res) => res.json({ ok: true }));

if (!config.metaAppSecret || !config.webhookVerifyToken) {
  console.warn("⚠ Falta META_APP_SECRET o WEBHOOK_VERIFY_TOKEN: el webhook de WhatsApp está desactivado hasta configurarlos.");
}
app.listen(config.port, () => {
  console.log(`BioAgente escuchando en :${config.port}`);
  console.log(`Webhook para Meta: ${config.publicUrl}/webhook`);
  console.log(`Panel: ${config.publicUrl}/panel/`);
});
