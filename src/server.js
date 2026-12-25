import express from "express";
import pino from "pino";
import QRCode from "qrcode";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || "/data";
const AUTH_DIR = path.join(DATA_DIR, "auth");
const PORT = Number(process.env.PORT || 3000);
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;
const logger = pino({ level: process.env.LOG_LEVEL || "info" });
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

const sessions = new Map();
const validStoreId = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
const safeEqual = (a, b) => {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
};
const requireInternal = (req, res, next) => {
  if (!INTERNAL_API_KEY || !safeEqual(req.get("x-mando-internal-key"), INTERNAL_API_KEY)) {
    return res.status(401).json({ error: "unauthorized" });
  }
  next();
};

async function connectStore(storeId) {
  if (!validStoreId(storeId)) throw new Error("invalid_store_id");
  const existing = sessions.get(storeId);
  if (existing?.socket && ["connecting", "connected", "qr"].includes(existing.status)) return existing;

  const authPath = path.join(AUTH_DIR, storeId);
  await fs.mkdir(authPath, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch (error) {
    logger.warn({ error: String(error) }, "Could not fetch latest WhatsApp Web version; using library default");
  }

  const record = { status: "connecting", qr: null, socket: null, lastError: null, updatedAt: new Date().toISOString() };
  sessions.set(storeId, record);
  const socket = makeWASocket({
    auth: state,
    version,
    logger: pino({ level: "silent" }),
    browser: Browsers.macOS("Desktop"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });
  record.socket = socket;
  socket.ev.on("creds.update", saveCreds);
  socket.ev.on("connection.update", async (update) => {
    if (update.qr) {
      try { record.qr = await QRCode.toDataURL(update.qr, { margin: 1, width: 280 }); }
      catch (error) { record.lastError = "qr_generation_failed"; }
      record.status = "qr";
      record.updatedAt = new Date().toISOString();
    }
    if (update.connection === "open") {
      record.status = "connected";
      record.qr = null;
      record.lastError = null;
      record.updatedAt = new Date().toISOString();
    }
    if (update.connection === "close") {
      const statusCode = update.lastDisconnect?.error?.output?.statusCode;
      record.status = statusCode === DisconnectReason.loggedOut ? "logged_out" : "disconnected";
      record.lastError = String(statusCode || "connection_closed");
      record.qr = null;
      record.socket = null;
      record.updatedAt = new Date().toISOString();
      if (statusCode !== DisconnectReason.loggedOut) {
        setTimeout(() => connectStore(storeId).catch((e) => logger.error({ storeId, error: String(e) }, "Reconnect failed")), 4000);
      }
    }
  });
  return record;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "mando-ai-whatsapp-qr", time: new Date().toISOString() }));
app.use("/internal", requireInternal);

app.post("/internal/sessions/:storeId/start", async (req, res) => {
  try {
    const record = await connectStore(req.params.storeId);
    res.status(202).json({ storeId: req.params.storeId, status: record.status });
  } catch (error) {
    res.status(400).json({ error: error.message || "start_failed" });
  }
});

app.get("/internal/sessions/:storeId", (req, res) => {
  const record = sessions.get(req.params.storeId);
  if (!record) return res.json({ storeId: req.params.storeId, status: "not_connected" });
  res.json({
    storeId: req.params.storeId,
    status: record.status,
    qrDataUrl: record.status === "qr" ? record.qr : null,
    lastError: record.lastError,
    updatedAt: record.updatedAt
  });
});

app.post("/internal/sessions/:storeId/disconnect", async (req, res) => {
  const { storeId } = req.params;
  if (!validStoreId(storeId)) return res.status(400).json({ error: "invalid_store_id" });
  const record = sessions.get(storeId);
  if (record?.socket) {
    try { await record.socket.logout(); } catch {}
    try { record.socket.end(undefined); } catch {}
  }
  sessions.delete(storeId);
  await fs.rm(path.join(AUTH_DIR, storeId), { recursive: true, force: true });
  res.json({ storeId, status: "disconnected" });
});

app.post("/internal/sessions/:storeId/test-message", async (req, res) => {
  const { storeId } = req.params;
  const { phone, message } = req.body || {};
  const record = sessions.get(storeId);
  if (!record || record.status !== "connected" || !record.socket) return res.status(409).json({ error: "whatsapp_not_connected" });
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return res.status(400).json({ error: "invalid_phone" });
  if (typeof message !== "string" || !message.trim() || message.length > 1000) return res.status(400).json({ error: "invalid_message" });
  try {
    await record.socket.sendMessage(digits + "@s.whatsapp.net", { text: message.trim() });
    res.json({ sent: true });
  } catch (error) {
    res.status(502).json({ error: "send_failed" });
  }
});

app.use((error, _req, res, _next) => {
  logger.error({ error: String(error) }, "Unhandled request error");
  res.status(500).json({ error: "internal_error" });
});

await fs.mkdir(AUTH_DIR, { recursive: true });
app.listen(PORT, "0.0.0.0", () => logger.info({ port: PORT }, "MANDO AI QR service listening"));

for (const entry of await fs.readdir(AUTH_DIR, { withFileTypes: true }).catch(() => [])) {
  if (entry.isDirectory() && validStoreId(entry.name)) {
    connectStore(entry.name).catch((error) => logger.error({ storeId: entry.name, error: String(error) }, "Session restore failed"));
  }
}
