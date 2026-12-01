import crypto from "node:crypto";
import { config } from "./config.js";

const key = Buffer.from(config.masterKey, "hex");
if (key.length !== 32) {
  throw new Error("MASTER_KEY debe ser de 64 caracteres hex (genera uno con: openssl rand -hex 32)");
}

/** Cifra con AES-256-GCM. Formato: iv.tag.cipher (base64). */
export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}

export function decrypt(payload: string): string {
  const [iv, tag, enc] = payload.split(".").map((p) => Buffer.from(p, "base64"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

/** Verifica la firma X-Hub-Signature-256 que Meta envía en cada webhook. */
export function verifyMetaSignature(rawBody: Buffer, header: string | undefined): boolean {
  if (!config.metaAppSecret || !header?.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", config.metaAppSecret).update(rawBody).digest("hex");
  const given = header.slice("sha256=".length);
  if (given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}
