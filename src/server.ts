import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { admin } from "./admin.js";
import { config } from "./config.js";
import { verifyMetaSignature } from "./crypto.js";
import { processWebhook } from "./webhook.js";

const app = express();
app.disable("x-powered-by");

// 1) Verificación del webhook (Meta llama esto una vez al configurarlo)
app.get("/webhook", (req, res) => {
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

// 3) API de administración + panel web
app.use("/api", admin);
const here = path.dirname(fileURLToPath(import.meta.url));
app.use("/panel", express.static(path.join(here, "..", "public")));
app.get("/", (_req, res) => res.redirect("/panel/"));
app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(config.port, () => {
  console.log(`BioAgente escuchando en :${config.port}`);
  console.log(`Webhook para Meta: ${config.publicUrl}/webhook`);
  console.log(`Panel: ${config.publicUrl}/panel/`);
});
