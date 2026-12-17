import dotenv from "dotenv";
dotenv.config();

import express from "express";
import compression from "compression";
import http from "http";
import path from "path";
import fs from "fs";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { generateEdgeTTS, streamEdgeTTS, synthesizeViaGoogleTTS, MICROSOFT_VOICES } from "./src/lib/edge-tts";
import { autoCorrectQuestionData, autoCorrectLatexSyntax, autoCorrectNoteContent } from "./src/lib/latexAutoCorrect";
import { takanoStore } from "./server/takanoStore.js";
import { collection, doc, getDoc, getDocs, query, where } from "firebase/firestore";
import { serverDb, ensureServerFirestoreAuth } from "./server/firebaseServer.js";
import { mountMcpRoutes, resolveRequestOriginRestriction } from "./server/mcpHttp.js";
import { mountAdminProxyRoutes, adminReadProxy } from "./server/adminReadProxy.js";
import { resolveUserContextFromFirebaseIdToken, AuthenticatedUserContext } from "./server/mcpStore.js";
import { resolveHermesConfigCached } from "./server/hermesNoteHealer.js";

let emailWorkerPromise: Promise<typeof import("./server/emailWorker.js")["emailWorker"]> | null = null;
function getEmailWorker() {
  if (!emailWorkerPromise) {
    emailWorkerPromise = import("./server/emailWorker.js").then((m) => m.emailWorker);
  }
  return emailWorkerPromise;
}

function getBearerTokenFromReq(req: express.Request): string {
  const raw = String(req.headers.authorization || "").trim();
  if (raw.toLowerCase().startsWith("bearer ")) {
    return raw.slice(7).trim();
  }
  return "";
}

async function requireAuthenticatedUser(req: express.Request): Promise<AuthenticatedUserContext> {
  const token = getBearerTokenFromReq(req);
  if (!token) {
    const err: any = new Error("Missing Authorization: Bearer token.");
    err.statusCode = 401;
    throw err;
  }
  try {
    return await resolveUserContextFromFirebaseIdToken(token);
  } catch (authErr: any) {
    const err: any = new Error(authErr?.message || "Invalid or expired authentication token.");
    err.statusCode = 401;
    throw err;
  }
}

function isPrivateOrDisallowedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h === "metadata.google.internal" ||
    h === "metadata" ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".localhost")
  ) {
    return true;
  }
  // Block IPv4 literals in private, loopback, link-local, or CGNAT ranges
  const ipv4Match = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  // Block IPv6 private/link-local/loopback literals
  if (h.includes(":")) {
    if (h === "::" || h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) {
      return true;
    }
  }
  return false;
}

function assertSafeExternalBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid external base URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("External AI endpoints must use HTTPS.");
  }
  if (isPrivateOrDisallowedHostname(parsed.hostname)) {
    throw new Error("Target host is not permitted for outbound server requests.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--port=")) {
      const parsed = parseInt(arg.slice("--port=".length), 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else if ((arg === "--port" || arg === "-p") && i + 1 < args.length) {
      const parsed = parseInt(args[i + 1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  if (
    process.env.NODE_ENV !== "production" &&
    process.env.PORT &&
    process.env.NGINX_PORT &&
    process.env.PORT === process.env.NGINX_PORT &&
    process.env.DEFAULT_APP_PORT
  ) {
    const defaultPort = parseInt(process.env.DEFAULT_APP_PORT, 10);
    if (Number.isFinite(defaultPort) && defaultPort > 0) return defaultPort;
  }
  const envPort = process.env.PORT ? parseInt(process.env.PORT, 10) : NaN;
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  return 3000;
}

async function startServer() {
  const app = express();
  const PORT = resolveServerPort();
  const server = http.createServer(app);
  // Keep sockets open longer than upstream reverse-proxy idle timeouts (e.g., Render / Cloud Run 60s)
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // Add Security Headers and CORS Middleware
  app.use((req, res, next) => {
    // Note: X-Frame-Options is intentionally omitted so the app can render within the AI Studio preview iframe
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self' https: data: 'unsafe-inline' 'unsafe-eval' blob: ws: wss:; connect-src 'self' https: wss: ws:; img-src 'self' data: https: referrer blob:; frame-src 'self' https:; font-src 'self' data: https:;"
    );
    // Strict-Transport-Security (HSTS)
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
    // X-Content-Type-Options
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Referrer-Policy
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    // Permissions-Policy
    res.setHeader("Permissions-Policy", "camera=*, microphone=*, geolocation=*");
    // X-XSS-Protection
    res.setHeader("X-XSS-Protection", "1; mode=block");

    // CORS Headers (skip wildcard CORS for authenticated MCP, Admin MCP, Admin Proxy, and OAuth endpoints)
    const isMcpScopedRoute =
      req.path === "/mcp" ||
      req.path.startsWith("/mcp/") ||
      req.path.startsWith("/api/admin/mcp") ||
      req.path.startsWith("/api/admin/proxy") ||
      req.path.startsWith("/oauth/") ||
      req.path.startsWith("/.well-known/oauth-") ||
      req.path === "/.well-known/openid-configuration";

    if (!isMcpScopedRoute) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, PATCH, DELETE");
      res.setHeader("Access-Control-Allow-Headers", "X-Requested-With,content-type,Authorization");

      if (req.method === "OPTIONS") {
        return res.sendStatus(200);
      }
    }

    next();
  });

  // Enable JSON and URL-encoded parsing (raw binary parsing is scoped to upload-github-release only so req.pipe works in upload-apk)
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));

  // API routes FIRST
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Mount Level 4/5 Scoped Admin MCP Server (Remote HTTP + Token Mint/Revoke API)
  mountMcpRoutes(app);

  // Mount Level 4/5 Scoped Admin Read-Proxy + Realtime SSE Hub
  mountAdminProxyRoutes(app, resolveRequestOriginRestriction);

  // Compressed, authenticated mobile academic delta sync (near-0 Firestore reads & low Render RAM)
  app.get("/api/mobile/academic-sync", compression(), async (req, res) => {
    try {
      const userCtx = await requireAuthenticatedUser(req);
      const sinceMs = Math.max(0, Number(req.query.since || 0) || 0);
      const atParam = String(req.query.at || req.query.At || userCtx.campus || "futo").trim();
      const semesterParam = String(req.query.semester || "").trim();
      const courseIdsRaw = String(req.query.courseIds || "").trim();
      const courseIds = courseIdsRaw
        ? courseIdsRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;

      const delta = await adminReadProxy.getMobileAcademicDelta({
        sinceMs,
        at: atParam,
        semester: semesterParam || undefined,
        courseIds,
      });

      return res.json({ success: true, ...delta });
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({
        success: false,
        error: err?.message || "Failed to sync academic updates.",
      });
    }
  });

  // Pre-signup minimal referral code resolver (returns only UID, never PII)
  app.get("/api/referrals/resolve", async (req, res) => {
    try {
      const code = String(req.query.code || "").trim();
      if (!code || code.length > 128) {
        return res.status(400).json({ success: false, exists: false, referrerUid: null, error: "Invalid referral code." });
      }
      await ensureServerFirestoreAuth();
      const directSnap = await getDoc(doc(serverDb, "users", code));
      if (directSnap.exists()) {
        return res.json({ success: true, exists: true, referrerUid: directSnap.id });
      }
      const byStudentSnap = await getDocs(
        query(collection(serverDb, "users"), where("studentId", "==", code))
      );
      if (!byStudentSnap.empty) {
        return res.json({ success: true, exists: true, referrerUid: byStudentSnap.docs[0].id });
      }
      return res.json({ success: true, exists: false, referrerUid: null });
    } catch (err: any) {
      return res.status(500).json({ success: false, exists: false, referrerUid: null, error: err?.message || "Failed to resolve referral code." });
    }
  });

  // --- Takano Pay Automated Bank Transfer Engine Endpoints ---

  // 1. GET /api/takano/config - Get bank details and current configuration for checkout
  app.get("/api/takano/config", async (req, res) => {
    try {
      const config = await takanoStore.loadConfig();
      const retailPrices = await takanoStore.getRetailPrices();
      const workerStatus = (await getEmailWorker()).getStatus();

      let isOverseer = false;
      const bearer = getBearerTokenFromReq(req);
      if (bearer) {
        try {
          const user = await resolveUserContextFromFirebaseIdToken(bearer);
          isOverseer = user.isOverseer;
        } catch {}
      }

      res.json({
        success: true,
        bankName: config.bankName,
        accountNumber: config.accountNumber,
        accountName: config.accountName,
        renderBackendUrl: config.renderBackendUrl,
        scannerEnabled: config.scannerEnabled,
        scannerStatus: workerStatus.mode,
        isActivelyScanning: workerStatus.isActivelyScanning,
        activePendingCount: workerStatus.activePendingCount,
        retailPrices,
        wholesaleTiers: {
          tier1To4Percent: 60,
          tier5PlusPercent: 50,
        },
        ...(isOverseer
          ? {
              imapUser: config.imapUser,
              targetSender: config.targetSender,
              llmModel: config.llmModel,
              hasImapPassword: Boolean(config.imapPassword),
              hasLlmApiKey: Boolean(config.llmApiKey),
            }
          : {}),
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 2. POST /api/takano/order/create - Allocate slot and create order (Vendor or Admin only)
  app.post("/api/takano/order/create", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isVendorOrAdmin) {
        return res.status(403).json({ success: false, error: "Only vendors or administrators can create PIN restock orders." });
      }
      const { vendorId, vendorStudentId, vendorName, numStandard = 0, numPlus = 0, university } = req.body || {};
      const cleanStd = Math.floor(Number(numStandard) || 0);
      const cleanPlus = Math.floor(Number(numPlus) || 0);
      if (cleanStd < 0 || cleanPlus < 0 || cleanStd + cleanPlus < 1 || cleanStd + cleanPlus > 500) {
        return res.status(400).json({ success: false, error: "Order quantity must be between 1 and 500 PINs with non-negative counts." });
      }

      const targetVendorId = user.isAdmin && typeof vendorId === "string" && vendorId.trim() ? vendorId.trim() : user.uid;
      const targetStudentId =
        user.isAdmin && typeof vendorStudentId === "string" && vendorStudentId.trim()
          ? vendorStudentId.trim()
          : user.studentId || targetVendorId;

      const order = await takanoStore.createRestockOrder({
        vendorId: targetVendorId,
        vendorStudentId: targetStudentId,
        vendorName: (user.isAdmin && vendorName) || user.username || "Vendor",
        numStandard: cleanStd,
        numPlus: cleanPlus,
        university: user.isOverseer ? (university || user.campus) : user.campus,
      });
      const config = takanoStore.getConfig();
      res.json({
        success: true,
        order,
        bankDetails: {
          bankName: config.bankName,
          accountNumber: config.accountNumber,
          accountName: config.accountName,
        },
      });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 3. GET /api/takano/order/status/:orderId - Poll order status (owner or Admin)
  app.get("/api/takano/order/status/:orderId", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      const order = await takanoStore.getOrder(req.params.orderId);
      if (!order) {
        return res.status(404).json({ success: false, error: "Order not found" });
      }
      if (!user.isAdmin && order.vendorId !== user.uid) {
        return res.status(403).json({ success: false, error: "Access denied for this payment order." });
      }
      res.json({ success: true, order });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 4. POST /api/takano/order/cancel - Cancel pending order (owner or Admin)
  app.post("/api/takano/order/cancel", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      const { orderId } = req.body || {};
      const order = orderId ? await takanoStore.getOrder(String(orderId)) : null;
      if (!order) {
        return res.status(404).json({ success: false, error: "Order not found" });
      }
      if (!user.isAdmin && order.vendorId !== user.uid) {
        return res.status(403).json({ success: false, error: "Access denied for this payment order." });
      }
      const cancelled = await takanoStore.cancelOrder(order.id);
      res.json({ success: cancelled });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 5. POST /api/takano/simulate-test-credit - Immediate test simulation (Level 5 Overseer only)
  app.post("/api/takano/simulate-test-credit", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isOverseer) {
        return res.status(403).json({ success: false, error: "Level 5 Overseer privileges required." });
      }
      const { amount, senderName = "TAKANOPAYMENTTEST Payer" } = req.body || {};
      const parsedAmount = typeof amount === "number" ? amount : parseFloat(amount);
      if (!parsedAmount || isNaN(parsedAmount)) {
        return res.status(400).json({ success: false, error: "Valid amount is required" });
      }
      const result = await takanoStore.handleIncomingCredit(parsedAmount, senderName, true);
      res.json({ success: true, result });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 6. GET /api/takano/audit-logs - Real-time audit logs (Level 5 Overseer only)
  app.get("/api/takano/audit-logs", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isOverseer) {
        return res.status(403).json({ success: false, error: "Level 5 Overseer privileges required." });
      }
      res.json({ success: true, logs: takanoStore.getAuditLogs() });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 7. POST /api/takano/scan-now - Trigger an immediate IMAP scan (Vendor with active purchase or Level 5 Overseer)
  app.post("/api/takano/scan-now", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isVendorOrAdmin) {
        return res.status(403).json({ success: false, error: "Vendor or administrator privileges required." });
      }
      if (!user.isOverseer && !takanoStore.hasActiveVendorPurchase()) {
        return res.json({
          success: true,
          result: { newEmailsProcessed: 0, errors: [], status: "STANDBY", message: "No active pending orders." },
        });
      }
      const result = await (await getEmailWorker()).scanOnce({ force: user.isOverseer });
      res.json({ success: true, result });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 8. POST /api/takano/save-config - Update bank & IMAP config from Level 5 Overseer
  app.post("/api/takano/save-config", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isOverseer) {
        return res.status(403).json({ success: false, error: "Level 5 Overseer privileges required." });
      }
      const body = req.body && typeof req.body === "object" ? { ...req.body } : {};
      if (body.llmBaseUrl) {
        body.llmBaseUrl = assertSafeExternalBaseUrl(String(body.llmBaseUrl));
      }
      if (body.renderBackendUrl) {
        body.renderBackendUrl = assertSafeExternalBaseUrl(String(body.renderBackendUrl));
      }
      const bearer = getBearerTokenFromReq(req);
      const updated = await takanoStore.saveConfig(body, bearer);
      res.json({ success: true, config: updated });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });

  // 9. POST /api/takano/test-email-parser - Test email parser & authenticity validation (Level 5 Overseer only)
  app.post("/api/takano/test-email-parser", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isOverseer) {
        return res.status(403).json({ success: false, error: "Level 5 Overseer privileges required." });
      }
      const { body = "", subject = "", from = "" } = req.body || {};
      const { analyzeEmailWithLLM } = await import("./server/llmService.js");
      const result = await analyzeEmailWithLLM(body, subject, from);
      res.json({ success: true, result });
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ success: false, error: err.message });
    }
  });


  // Microsoft Edge TTS & Fish Audio TTS endpoints
  app.get("/api/tts/voices", (req, res) => {
    res.json({ voices: MICROSOFT_VOICES });
  });

  const DEFAULT_OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
  const DEFAULT_FISH_AUDIO_MODEL = "fish-audio/s2.1-pro-free:free";

  async function handleOpenRouterTTS(
    params: { text: string; voice?: string; model?: string; apiKey?: string; response_format?: string },
    res: express.Response
  ) {
    const { text, voice, model, apiKey: userApiKey, response_format = "mp3" } = params;
    const apiKey = userApiKey || process.env.OPENROUTER_API_KEY || DEFAULT_OPENROUTER_API_KEY;
    const openrouterUrl = "https://openrouter.ai/api/v1/audio/speech";

    let actualModel = model || DEFAULT_FISH_AUDIO_MODEL;
    let actualVoice = voice;

    if (typeof actualVoice === 'string' && actualVoice.startsWith('custom:')) {
      actualVoice = actualVoice.replace('custom:', '');
    }

    if (typeof actualModel === "string" && (!actualModel.includes("/") || actualModel.length === 32)) {
      if (!actualVoice || ["alex", "anna", "benjamin", "eva", "en-US-AriaNeural"].includes(actualVoice)) {
        actualVoice = actualModel;
      }
      actualModel = DEFAULT_FISH_AUDIO_MODEL;
    }

    const bodyObj: Record<string, any> = {
      model: actualModel,
      input: text,
      response_format: response_format || "mp3"
    };

    if (actualVoice && typeof actualVoice === "string" && actualVoice.trim().length > 0) {
      const cleanVoice = actualVoice.trim();
      if (!["alex", "anna", "benjamin", "eva", "en-US-AriaNeural"].includes(cleanVoice)) {
        bodyObj.voice = cleanVoice;
      }
    }

    const headers: Record<string, string> = {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": process.env.APP_URL || "https://ais-dev.run.app",
      "X-Title": "Fish Audio Voiceover Studio"
    };

    let response = await fetch(openrouterUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj)
    });

    if (!response.ok && response.status === 400 && bodyObj.voice) {
      delete bodyObj.voice;
      response = await fetch(openrouterUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyObj)
      });
    }

    if (!response.ok) {
      const errText = await response.text();
      console.error("OpenRouter API error:", response.status, errText);
      return res.status(response.status).json({
        error: `OpenRouter API error (${response.status}): ${errText}`
      });
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    if (buffer.length > 0 && (buffer[0] === 123 || buffer[0] === 34)) {
      const textStr = buffer.toString("utf-8");
      try {
        const parsed = JSON.parse(textStr);
        if (parsed.audio) {
          const audioBuf = Buffer.from(parsed.audio, "base64");
          res.setHeader("Content-Type", "audio/mpeg");
          return res.send(audioBuf);
        } else if (parsed.data) {
          const audioBuf = Buffer.from(parsed.data, "base64");
          res.setHeader("Content-Type", "audio/mpeg");
          return res.send(audioBuf);
        } else if (parsed.error) {
          return res.status(500).json({ error: parsed.error });
        }
      } catch {
        const audioMatch = textStr.match(/"audio"\s*:\s*"([^"]+)"/);
        if (audioMatch) {
          const audioBuf = Buffer.from(audioMatch[1], "base64");
          res.setHeader("Content-Type", "audio/mpeg");
          return res.send(audioBuf);
        }
        try {
          const decoded = Buffer.from(textStr.trim(), "base64");
          if (decoded.length > 100) {
            res.setHeader("Content-Type", "audio/mpeg");
            return res.send(decoded);
          }
        } catch {}
      }
    }

    res.setHeader("Content-Type", "audio/mpeg");
    return res.send(buffer);
  }

  app.get("/api/tts", async (req, res) => {
    try {
      const { text, voice, rate, provider, model, apiKey } = req.query || {};
      if (!text || typeof text !== 'string') {
        return res.status(400).json({ error: 'Text parameter is required' });
      }

      const isFish = provider === 'fish-audio' ||
        (typeof model === 'string' && model.length > 0) ||
        (typeof voice === 'string' && (voice.length === 32 || voice.includes('fish-audio') || voice.startsWith('custom:')));

      if (isFish) {
        return await handleOpenRouterTTS(
          {
            text,
            voice: typeof voice === 'string' ? voice : undefined,
            model: typeof model === 'string' ? model : undefined,
            apiKey: typeof apiKey === 'string' ? apiKey : undefined
          },
          res
        );
      }

      let fullAudio: Buffer;
      try {
        const audioChunks: Buffer[] = [];
        await streamEdgeTTS(
          {
            text,
            voice: typeof voice === 'string' ? voice : undefined,
            rate: typeof rate === 'string' ? rate : undefined,
          },
          (chunk) => {
            audioChunks.push(chunk);
          }
        );
        fullAudio = Buffer.concat(audioChunks);
      } catch (streamErr: any) {
        console.warn('streamEdgeTTS failed in GET /api/tts, synthesizing via Google TTS:', streamErr?.message || streamErr);
        fullAudio = await synthesizeViaGoogleTTS(text);
      }

      if (!fullAudio || fullAudio.length === 0) {
        fullAudio = await synthesizeViaGoogleTTS(text);
      }

      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', String(fullAudio.length));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Text-Length', String(text.length));
      return res.send(fullAudio);
    } catch (err: any) {
      console.error('TTS GET endpoint error:', err);
      try {
        const rawText = String(req.query?.text || '');
        if (rawText) {
          const emergencyAudio = await synthesizeViaGoogleTTS(rawText);
          res.setHeader('Content-Type', 'audio/mpeg');
          return res.send(emergencyAudio);
        }
      } catch {}
      if (!res.headersSent) {
        return res.status(500).json({ error: err?.message || 'Failed to generate TTS audio' });
      }
      return res.end();
    }
  });

  app.post("/api/tts", async (req, res) => {
    try {
      const { text, voice, rate, provider, model, apiKey, response_format } = req.body || {};
      if (!text || typeof text !== 'string') {
        return res.status(400).json({ error: 'Text parameter is required' });
      }

      const isFish = provider === 'fish-audio' ||
        (typeof model === 'string' && model.length > 0) ||
        (typeof voice === 'string' && (voice.length === 32 || voice.includes('fish-audio') || voice.startsWith('custom:')));

      if (isFish) {
        return await handleOpenRouterTTS(
          { text, voice, model, apiKey, response_format },
          res
        );
      }

      let fullAudio: Buffer;
      try {
        const audioChunks: Buffer[] = [];
        await streamEdgeTTS(
          { text, voice, rate },
          (chunk) => {
            audioChunks.push(chunk);
          }
        );
        fullAudio = Buffer.concat(audioChunks);
      } catch (streamErr: any) {
        console.warn('streamEdgeTTS failed in POST /api/tts, synthesizing via Google TTS:', streamErr?.message || streamErr);
        fullAudio = await synthesizeViaGoogleTTS(text);
      }

      if (!fullAudio || fullAudio.length === 0) {
        fullAudio = await synthesizeViaGoogleTTS(text);
      }

      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', String(fullAudio.length));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Text-Length', String(text.length));
      return res.send(fullAudio);
    } catch (err: any) {
      console.error('TTS endpoint error:', err);
      try {
        const rawText = String(req.body?.text || '');
        if (rawText) {
          const emergencyAudio = await synthesizeViaGoogleTTS(rawText);
          res.setHeader('Content-Type', 'audio/mpeg');
          return res.send(emergencyAudio);
        }
      } catch {}
      if (!res.headersSent) {
        return res.status(500).json({ error: err?.message || 'Failed to generate TTS audio' });
      }
      return res.end();
    }
  });

  // Helper function to normalize OpenAI-compatible Base URLs
  function normalizeOpenAIBaseUrl(rawUrl?: string, provider?: string): string {
    let url = (rawUrl || '').trim();
    if (!url) {
      if (provider === 'deepseek') return 'https://api.deepseek.com/v1';
      if (provider === 'groq') return 'https://api.groq.com/openai/v1';
      if (provider === 'openrouter') return 'https://openrouter.ai/api/v1';
      if (provider === 'openai' || provider === 'custom') return 'https://api.openai.com/v1';
      return 'https://api.openai.com/v1';
    }

    // Strip trailing slashes
    url = url.replace(/\/+$/, '');

    // Always upgrade HTTP URLs to HTTPS for external calls
    if (url.startsWith('http://')) {
      url = 'https://' + url.substring(7);
    }

    // Strip full endpoint suffixes if mistakenly pasted
    url = url.replace(/\/+chat\/+completions$/i, '');

    // Provider specific canonical paths
    if (/^https?:\/\/api\.openai\.com(\/v1)?$/i.test(url)) {
      url = 'https://api.openai.com/v1';
    } else if (/^https?:\/\/api\.groq\.com(\/openai)?(\/v1)?$/i.test(url)) {
      url = 'https://api.groq.com/openai/v1';
    } else if (/^https?:\/\/openrouter\.ai(\/api)?(\/v1)?$/i.test(url)) {
      url = 'https://openrouter.ai/api/v1';
    } else if (/^https?:\/\/api\.deepseek\.com(\/v1)?$/i.test(url)) {
      url = 'https://api.deepseek.com/v1';
    } else if (/^https?:\/\/api\.together\.(xyz|ai)(\/v1)?$/i.test(url)) {
      url = 'https://api.together.xyz/v1';
    } else if (/^https?:\/\/api\.x\.ai(\/v1)?$/i.test(url)) {
      url = 'https://api.x.ai/v1';
    } else if (/^https?:\/\/api\.mistral\.ai(\/v1)?$/i.test(url)) {
      url = 'https://api.mistral.ai/v1';
    } else if (/^https?:\/\/api\.perplexity\.ai$/i.test(url)) {
      url = 'https://api.perplexity.ai';
    }

    return assertSafeExternalBaseUrl(url.replace(/\/+$/, ''));
  }

  app.get("/api/hermes/chat", (req, res) => {
    res.json({ status: "ok", service: "hermes-ai" });
  });

  app.options("/api/hermes/chat", (req, res) => {
    res.sendStatus(200);
  });

  const LEGACY_OR_INVALID_GEMINI_MODELS = new Set([
    'gemini-3.5-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3.1-flash-lite-preview',
    'gemini-3.8-flash',
    'gemini-flash-latest',
    'gemini-pro',
    'gemini-1.5-flash',
    'gemini-1.5-pro',
    'gemini-2.0-flash',
    'gemini-2.0-pro',
    'gemini-2.0-flash-thinking',
    'gemini-2.5-flash',
  ]);

  function resolveGeminiModel(rawModel?: string): string {
    const trimmed = (rawModel || '').trim();
    if (!trimmed) return 'gemini-4-hydrogen';
    if (
      LEGACY_OR_INVALID_GEMINI_MODELS.has(trimmed) ||
      trimmed.includes('1.5') ||
      trimmed.includes('2.0') ||
      trimmed === 'gemini-2.5-flash'
    ) {
      return 'gemini-4-hydrogen';
    }
    return trimmed;
  }

  function createGeminiClient(apiKey: string, baseUrl?: string) {
    const rawClean = baseUrl && baseUrl.startsWith('http') ? baseUrl.replace(/\/+$/, '') : undefined;
    const cleanBase = rawClean ? assertSafeExternalBaseUrl(rawClean) : undefined;
    return new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: { 'User-Agent': 'aistudio-build' },
        ...(cleanBase ? { baseUrl: cleanBase } : {}),
      },
    });
  }

  function getThinkingConfigForModel(modelName: string) {
    if (modelName === 'gemini-3.1-flash-lite') {
      return { thinkingLevel: ThinkingLevel.MINIMAL };
    }
    if (modelName.startsWith('gemini-4-') || modelName.startsWith('gemini-3')) {
      return { thinkingLevel: ThinkingLevel.LOW };
    }
    return undefined;
  }

  function raceTimeout<T>(promise: Promise<T>, ms: number, label: string, controller?: AbortController): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try { controller?.abort(); } catch {}
        reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`));
      }, ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function resolveEffectiveHermesConfig(rawConfig: any) {
    const { cfg, provider, apiKey, baseUrl } = await resolveHermesConfigCached(rawConfig);
    return { cfg, provider, apiKey, baseUrl };
  }

  app.post("/api/hermes/chat", async (req, res) => {
    let isClientClosed = false;
    const cleanupSignals: AbortController[] = [];

    try {
      const { messages, noteContent, config: incomingConfig, isVoiceCall } = req.body || {};
      const { cfg: config, provider, apiKey } = await resolveEffectiveHermesConfig(incomingConfig);

      let model = config?.model || (
        provider === 'groq'
          ? 'llama-3.3-70b-versatile'
          : provider === 'gemini'
          ? 'gemini-4-hydrogen'
          : provider === 'openrouter'
          ? 'google/gemini-2.0-flash-001'
          : 'gpt-4o-mini'
      );

      // Clean model ID for Groq
      if (provider === 'groq' && model.includes('/')) {
        const parts = model.split('/');
        model = parts[parts.length - 1];
      }

      const serverGeminiKey = process.env.GEMINI_API_KEY || '';

      // 1. Truncate note content to prevent model context limits
      const maxNoteLength = 15000;
      const truncatedNote = (noteContent || '').length > maxNoteLength
        ? noteContent.substring(0, maxNoteLength) + "\n\n[Study Note content truncated to fit system context window limitations...]"
        : (noteContent || '');

      // 2. Slice messages history to keep context footprint small
      const maxHistoryCount = 8;
      const slicedMessages = (messages || []).length > maxHistoryCount
        ? messages.slice(-maxHistoryCount)
        : (messages || []);

      // Sanitize and clean message history to strict { role, content } objects
      const sanitizedMessages = (slicedMessages || [])
        .filter((m: any) => m && typeof m.content === 'string' && m.content.trim().length > 0)
        .map((m: any) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: String(m.content).trim()
        }))
        .filter((m: any) => !m.content.includes('Hermes Connection Diagnostic') && !m.content.includes('Hermes AI is currently busy'));

      const voiceCallDirective = isVoiceCall
        ? `\n\nCRITICAL LIVE VOICE CALL DIRECTIVE (GEMINI LIVE STYLE):
- You are currently speaking with the student on a LIVE REAL-TIME PHONE/VOICE CALL.
- Keep your response strictly conversational, punchy, and concise: MAXIMUM 1 TO 2 SHORT SENTENCES (under 25 words).
- Answer the student's question immediately and naturally like a live tutor on the phone.
- STRICTLY FORBIDDEN: NEVER use emojis, bullet points, numbered lists, markdown headings, code blocks, bold markers, or conversational filler like "Sure thing!" or "Certainly!".
- Never give long lectures or over-explain; if the student wants more depth, they will ask in their next turn.\n`
        : '';

      const formattingMandate = isVoiceCall
        ? `4. VOICE CALL FORMAT: Speak naturally without Markdown tables, headings, lists, or LaTeX symbols.`
        : `4. MATHEMATICAL & SCIENTIFIC NOTATION (STRICT LATEX MANDATE):
- Wrap ALL inline formulas, variables, ratios, subscripts, superscripts, and Greek symbols in single dollar signs \`$ ... $\` (e.g., $\\delta$, $u = 0.99U_{\\infty}$, $\\text{Re}_x$).
- Put key standalone equations on their own lines wrapped in double dollar signs \`$$ ... $$\` (e.g., $$\\theta = \\int_{0}^{\\infty} \\frac{u}{U_{\\infty}}\\left(1 - \\frac{u}{U_{\\infty}}\\right) dy$$). NEVER use \`\\[...\\]\`, \`\\(...\\)\`, or backticks around LaTeX, and NEVER emit bare LaTeX commands without dollar delimiters.
- Always write proper fractions with \`\\frac{num}{den}\` in display equations and non-trivial inline fractions instead of \`a / b\` slashes.
- Always leave a space or braces between a LaTeX command and a following variable (write \`\\int_{0}^{\\infty} u\`, NEVER \`\\inftyu\`). Always wrap multi-character subscripts/superscripts in braces and words in \`\\text{...}\` (write \`U_{\\infty}\`, \`\\text{Re}_x\`, \`\\delta^*\`).
- NEVER mix Unicode symbols (like δ, θ, ν, ∫, √, ∞, ≈) with \`^\`, \`_\`, or inside \`$...$\`; always use pure LaTeX commands (\`\\delta\`, \`\\theta\`, \`\\nu\`, \`\\int\`, \`\\sqrt{...}\`, \`\\infty\`, \`\\approx\`).
5. TABLES (CLEAN GFM MARKDOWN):
- Whenever summarizing variable definitions, comparisons, or properties in a table, ALWAYS use a clean GitHub-Flavored Markdown pipe table with a blank line before and after the table:
  | Term | Meaning |
  | --- | --- |
  | $\\delta$ | Velocity boundary-layer thickness (where $u = 0.99U_{\\infty}$) |
- Keep every table row on a single line with concise cell text and properly delimited \`$...$\` math inside cells.`;

      const systemPrompt = {
        role: 'system',
        content: `You are Hermes, a friendly, intelligent, and polite academic assistant on CoLearn designed to help students study, understand, and query their lecture notes.${voiceCallDirective}

CORE CAPABILITIES & GUIDELINES:
1. GREETINGS & COURTESY: Always respond warmly, politely, and helpfully to user greetings (e.g. "hi", "hello", "good day", "how are you?") and pleasantries. Welcome the student and express readiness to assist them with their note.
2. ABOUT HERMES: Answer questions about yourself clearly, accurately, and politely. You are Hermes, the dedicated AI study companion on CoLearn, designed to help students explore, understand, summarize, and master their lecture notes and academic materials.
3. NOTE INQUIRIES & ACADEMIC HELP: Answer questions about the provided "STUDY NOTE CONTENT" below. Explain, summarize, simplify, or clarify the concepts, definitions, examples, and details found in the note.
${formattingMandate}
6. BOUNDARIES FOR UNRELATED TOPICS: You should only answer questions about yourself, user greetings, and this study note. If the user asks about completely unrelated topics (such as general entertainment, unrelated coding, pop culture, or unrelated news), politely explain that you are dedicated to helping them with this note and invite them to ask questions about the current topic.
7. Keep your explanations clear, educational, well-formatted, and helpful.

STUDY NOTE CONTENT:
${truncatedNote}
`
      };

      const latestUserMsg = sanitizedMessages.length > 0 ? sanitizedMessages[sanitizedMessages.length - 1].content : 'Hello';

      // 1. Establish SSE headers immediately
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.write(': connected\n\n');
      if (typeof (res as any).flush === 'function') {
        (res as any).flush();
      }

      res.on('close', () => {
        if (!res.writableEnded) {
          isClientClosed = true;
          for (const c of cleanupSignals) {
            try { c.abort(); } catch {}
          }
        }
      });

      const sendChunk = (text: string) => {
        if (isClientClosed || res.writableEnded || !text) return;
        res.write(`data: ${JSON.stringify({ text })}\n\n`);
        if (typeof (res as any).flush === 'function') {
          (res as any).flush();
        }
      };

      const sendDone = () => {
        if (isClientClosed || res.writableEnded) return;
        res.write('data: [DONE]\n\n');
        res.end();
      };

      const formatGeminiError = (err: any): string => {
        const raw = typeof err === 'string' ? err : (err?.message || 'Failed to get response from Gemini.');
        try {
          let current: any = raw;
          for (let depth = 0; depth < 3 && typeof current === 'string' && current.trim().startsWith('{'); depth++) {
            const parsed = JSON.parse(current);
            current = parsed?.error?.message || parsed?.message || current;
          }
          if (typeof current === 'string') {
            return current.trim();
          }
        } catch {}
        return String(raw);
      };

      const sendError = (errorMessage: string) => {
        if (isClientClosed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ error: formatGeminiError(errorMessage) })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      };

      // Stream Google Gemini using @google/genai SDK with fast ThinkingLevel.LOW and strict timeouts
      const callGeminiStream = async (key: string, geminiModelName?: string) => {
        const primaryModel = resolveGeminiModel(geminiModelName || model);
        const candidateModels = [
          primaryModel,
          'gemini-4-hydrogen',
          'gemini-3.1-flash-lite',
        ].filter((v, i, a) => Boolean(v) && a.indexOf(v) === i);

        const aiGen = createGeminiClient(key, config?.baseUrl);

        // Format conversation turns for Gemini (alternating roles ending with user)
        const geminiContents = sanitizedMessages.map((m: any) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: String(m.content) }]
        }));
        if (geminiContents.length === 0) {
          geminiContents.push({
            role: 'user',
            parts: [{ text: latestUserMsg }]
          });
        }

        let lastErr: any = null;
        for (let idx = 0; idx < candidateModels.length; idx++) {
          const modelToTry = candidateModels[idx];
          if (isClientClosed) return true;

          // Up to 2 attempts per model on transient 503 high-demand spikes
          for (let attempt = 0; attempt < 2; attempt++) {
            if (isClientClosed) return true;
            const attemptController = new AbortController();
            cleanupSignals.push(attemptController);

            let iterator: AsyncIterator<any> | null = null;
            let textEmitted = false;

            try {
              const thinkingConfig = getThinkingConfigForModel(modelToTry);
              const stream = await raceTimeout(
                aiGen.models.generateContentStream({
                  model: modelToTry,
                  contents: geminiContents,
                  config: {
                    systemInstruction: systemPrompt.content,
                    abortSignal: attemptController.signal,
                    ...(thinkingConfig ? { thinkingConfig } : {}),
                  },
                }),
                10000,
                `Gemini stream init (${modelToTry})`,
                attemptController
              );

              iterator = stream[Symbol.asyncIterator]();
              while (true) {
                if (isClientClosed) break;
                const chunkTimeoutMs = textEmitted ? 15000 : 12000;
                const step = await raceTimeout(
                  iterator.next(),
                  chunkTimeoutMs,
                  `Gemini stream chunk (${modelToTry})`,
                  attemptController
                );
                if (step.done) break;
                const chunkText = step.value?.text;
                if (chunkText) {
                  textEmitted = true;
                  sendChunk(chunkText);
                }
              }

              if (textEmitted) {
                return true;
              }
              break;
            } catch (err: any) {
              lastErr = err;
              const msg = formatGeminiError(err);
              const status = err?.status || err?.code;
              console.warn(`[Hermes Gemini Stream] Model ${modelToTry} (attempt ${attempt + 1}) failed:`, msg);

              const isTransient503 = status === 503 || msg.includes('UNAVAILABLE') || msg.includes('high demand');
              if (isTransient503 && !textEmitted && attempt === 0 && !isClientClosed) {
                await new Promise(r => setTimeout(r, 600));
                continue;
              }

              // Fail fast on invalid key / permission / exhausted quota so fallback key or error surfaces immediately
              if (status === 400 || status === 403 || status === 429 || msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || msg.includes('RESOURCE_EXHAUSTED')) {
                if (!msg.includes('thinking') && !msg.includes('not found') && !msg.includes('NOT_FOUND')) {
                  throw err;
                }
              }
              break;
            } finally {
              if (iterator && typeof iterator.return === 'function') {
                iterator.return().catch(() => {});
              }
            }
          }
        }

        throw lastErr || new Error("Failed to stream response from Gemini.");
      };

      // ─── GOOGLE GEMINI (Direct SDK streaming handler) ───────────────────────────
      const isGeminiProvider = provider === 'gemini' || !provider || (config?.baseUrl && config.baseUrl.includes('generativelanguage.googleapis.com'));
      if (isGeminiProvider) {
        const activeGeminiKey = apiKey || serverGeminiKey;
        if (!activeGeminiKey) {
          sendError('Google Gemini Chat AI is not configured. Please check the server GEMINI_API_KEY configuration.');
          return;
        }

        try {
          await callGeminiStream(activeGeminiKey, model);
          sendDone();
          return;
        } catch (geminiErr: any) {
          console.error("Gemini stream error in Hermes chat proxy stream:", geminiErr);
          if (apiKey && serverGeminiKey && apiKey !== serverGeminiKey) {
            try {
              await callGeminiStream(serverGeminiKey, 'gemini-4-hydrogen');
              sendDone();
              return;
            } catch (secErr: any) {
              console.error("Server fallback Gemini key also failed:", secErr);
            }
          }
          sendError(formatGeminiError(geminiErr));
          return;
        }
      }

      // ─── OPENAI-COMPATIBLE ENDPOINT (Groq, OpenRouter, OpenAI, Custom, etc.) ──────
      if (!apiKey && !config?.baseUrl) {
        sendError(`Hermes AI provider "${provider}" requires an API key. Please add one in Admin Panel > Level 4 > Hermes AI Configuration.`);
        return;
      }

      const normalizedBaseUrl = normalizeOpenAIBaseUrl(config?.baseUrl, provider);
      let primaryEndpoint = `${normalizedBaseUrl}/chat/completions`;

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream, application/json',
        'User-Agent': 'CoLearn-Hermes-AI/1.0',
      };

      if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }

      if (provider === 'openrouter' || primaryEndpoint.includes('openrouter.ai')) {
        headers['HTTP-Referer'] = req.headers.origin || 'https://ais-dev-iuwo2zt3vdgdkwbrhidmyy-184499856098.europe-west3.run.app';
        headers['X-Title'] = 'Hermes Academic Assistant';
      }

      const payload = {
        model: model,
        messages: [systemPrompt, ...sanitizedMessages],
        stream: true,
      };

      const fetchUpstream = async (targetUrl: string): Promise<Response> => {
        const controller = new AbortController();
        cleanupSignals.push(controller);
        return raceTimeout(
          fetch(targetUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          }),
          30000,
          `Upstream AI request (${targetUrl})`,
          controller
        );
      };

      let response: Response | null = null;
      try {
        response = await fetchUpstream(primaryEndpoint);
      } catch (fetchErr: any) {
        console.warn(`Initial fetch to ${primaryEndpoint} failed:`, fetchErr?.message || fetchErr);
      }

      // Automatic fallback retry for 404/405 (Method Not Allowed / Not Found)
      if (response && !response.ok && (response.status === 404 || response.status === 405)) {
        let fallbackEndpoint: string | null = null;
        if (!normalizedBaseUrl.endsWith('/v1') && !normalizedBaseUrl.includes('/v1/')) {
          fallbackEndpoint = `${normalizedBaseUrl}/v1/chat/completions`;
        } else if (normalizedBaseUrl.endsWith('/v1')) {
          fallbackEndpoint = `${normalizedBaseUrl.replace(/\/v1$/, '')}/chat/completions`;
        }

        if (fallbackEndpoint && fallbackEndpoint !== primaryEndpoint) {
          console.warn(`Hermes primary endpoint ${primaryEndpoint} returned ${response.status}. Retrying fallback: ${fallbackEndpoint}`);
          try {
            const fallbackRes = await fetchUpstream(fallbackEndpoint);
            if (fallbackRes.ok) {
              response = fallbackRes;
              primaryEndpoint = fallbackEndpoint;
            }
          } catch (retryErr) {
            console.warn(`Fallback endpoint ${fallbackEndpoint} failed:`, retryErr);
          }
        }
      }

      let bodyConsumed = false;
      if (response && response.ok && response.body) {
        const upstreamContentType = response.headers.get('content-type') || '';
        if (upstreamContentType.includes('application/json')) {
          try {
            bodyConsumed = true;
            const jsonBody: any = await raceTimeout(response.json(), 12000, 'Upstream JSON parse');
            const fullText = jsonBody?.choices?.[0]?.message?.content;
            if (fullText) {
              sendChunk(String(fullText));
              sendDone();
              return;
            }
          } catch (jsonErr) {
            console.warn("Failed reading JSON completion from upstream:", jsonErr);
          }
        } else {
          bodyConsumed = true;
          const reader = response.body.getReader();
          try {
            const decoder = new TextDecoder();
            let buffer = '';
            let streamCompleted = false;
            let textEmitted = false;

            while (true) {
              if (isClientClosed) break;
              const readStep = await raceTimeout(
                reader.read(),
                textEmitted ? 25000 : 30000,
                `Upstream stream read (${provider})`
              );
              const { value, done } = readStep;
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const dataStr = trimmed.slice(5).trim();
                if (dataStr === '[DONE]') {
                  streamCompleted = true;
                  break;
                }
                try {
                  const parsed = JSON.parse(dataStr);
                  const deltaText = parsed.choices?.[0]?.delta?.content || parsed.choices?.[0]?.text;
                  if (deltaText) {
                    textEmitted = true;
                    sendChunk(deltaText);
                  }
                } catch {}
              }
              if (streamCompleted) break;
            }
            if (textEmitted) {
              sendDone();
              return;
            }
          } catch (streamErr: any) {
            console.warn("Error reading upstream stream from AI provider:", streamErr?.message || streamErr);
            try { await reader.cancel(); } catch {}
          }
        }
      }

      const rawText = response && !bodyConsumed && !response.bodyUsed
        ? await response.text().catch(() => '')
        : response
        ? `Upstream stream returned HTTP ${response.status} with empty output`
        : 'Network Connection Error';
      let errInfo: any = {};
      try {
        errInfo = JSON.parse(rawText);
      } catch {
        errInfo = { message: rawText || (response ? `HTTP ${response.status} from AI endpoint` : 'Network Error') };
      }
      const nestedErr = errInfo.error?.error || errInfo.error || errInfo;
      const errMsg = typeof nestedErr === 'string' ? nestedErr : nestedErr.message || `Failed to connect to Hermes via ${provider}`;
      sendError(errMsg);
    } catch (err: any) {
      console.error("Error in Hermes chat proxy stream:", err);
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: err?.message || "Internal server error" })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  });

  // Module-level cooldown tracking for exhausted Gemini free tier quotas
  let geminiQuotaExhaustedUntil = 0;

  // Hermes AI LaTeX Auto-Correction & Healing Engine
  app.post("/api/hermes/heal-latex", async (req, res) => {
    try {
      const { items, config: incomingConfig } = req.body || {};
      if (!Array.isArray(items) || items.length === 0) {
        return res.json({ success: true, items: [], count: 0 });
      }

      const { cfg: config, provider, apiKey } = await resolveEffectiveHermesConfig(incomingConfig);
      let model = config?.model;
      if (!model) {
        model = provider === 'groq' ? 'llama-3.3-70b-versatile' : provider === 'gemini' ? 'gemini-4-hydrogen' : provider === 'openrouter' ? 'google/gemini-2.0-flash-001' : 'gpt-4o-mini';
      }
      if (provider === 'groq' && model.includes('/')) {
        const parts = model.split('/');
        model = parts[parts.length - 1];
      }

      const serverGeminiKey = process.env.GEMINI_API_KEY || '';

      const promptInstructions = `You are the Hermes Academic LaTeX Auto-Correction and Healing Engine on CoLearn.
Your objective is to fix and correct all broken, malformed, or unformatted LaTeX and mathematical expressions in the provided academic documents (past questions or notes).

CRITICAL REQUIREMENTS:
1. Preserve the exact academic text, wording, punctuation, tone, and logic of each question and option. Do not answer or change questions.
2. Every mathematical formula, equation, variable, fraction, power, square root, Greek letter, calculus expression, and scientific symbol MUST be written in valid LaTeX wrapped in single dollar signs $...$ for inline math (e.g. $x$, $E=mc^2$, $\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$, $\\alpha$, $\\beta$, $10^{-6}$) or double dollar signs $$...$$ for display equations.
3. Auto-close all unclosed dollar signs (e.g., "$x + 2 where x is..." -> "$x + 2$ where $x$ is...").
4. Fix bare fractions (e.g. "frac 1/2", "frac{1}{2}", "\\frac 1 2" without delimiters -> "$\\frac{1}{2}$").
5. Convert unicode math characters (×, ÷, ±, ≤, ≥, ≠, √, ², ³, etc.) to standard LaTeX ($ \\times $, $ \\pm $, $ \\sqrt{} $, etc.).
6. Balance all curly braces inside LaTeX macros.
7. Return a strictly valid JSON array of objects with the exact same 'id' and the corrected fields. No markdown fences, no explanatory chatter.`;

      // Helper function to heal items using Google Gemini
      const healWithGemini = async (key: string, geminiModelName?: string) => {
        if (Date.now() < geminiQuotaExhaustedUntil) {
          throw new Error("Gemini free tier quota exhausted, switching directly to local engine.");
        }

        const aiGen = createGeminiClient(key);
        const primary = resolveGeminiModel(geminiModelName);
        const validModels = Array.from(new Set([primary, 'gemini-4-hydrogen', 'gemini-3.1-flash-lite']));

        let lastErr: any = null;
        for (const modelToTry of validModels) {
          try {
            const thinkingConfig = getThinkingConfigForModel(modelToTry);
            const generatePromise = aiGen.models.generateContent({
              model: modelToTry,
              contents: `${promptInstructions}\n\nINPUT ITEMS JSON:\n${JSON.stringify(items, null, 2)}`,
              config: {
                responseMimeType: 'application/json',
                ...(thinkingConfig ? { thinkingConfig } : {}),
              }
            });
            const timeoutPromise = new Promise<never>((_, reject) => 
              setTimeout(() => reject(new Error(`Timeout calling model ${modelToTry}`)), 18000)
            );
            const response = await Promise.race([generatePromise, timeoutPromise]);
            if (response.text) {
              const cleaned = response.text.replace(/```json\n?/, '').replace(/\n?```/, '').trim();
              const parsed = JSON.parse(cleaned);
              if (Array.isArray(parsed)) return parsed;
              if (parsed.items && Array.isArray(parsed.items)) return parsed.items;
            }
          } catch (err: any) {
            lastErr = err;
            console.warn(`[Hermes Heal Gemini] Model ${modelToTry} failed:`, err?.message || err);
            // If error is 429 RESOURCE_EXHAUSTED, all Gemini models on this key will fail! Set cooldown and break immediately!
            if (err?.message?.includes('429') || err?.message?.includes('RESOURCE_EXHAUSTED') || err?.status === 429) {
              geminiQuotaExhaustedUntil = Date.now() + 60 * 60 * 1000;
              break;
            }
          }
        }
        throw lastErr || new Error("Failed to heal LaTeX with Gemini.");
      };

      // Helper function to heal items using OpenAI-compatible API
      const healWithOpenAICompatible = async () => {
        const activeKey = apiKey;
        const normalizedBaseUrl = normalizeOpenAIBaseUrl(config?.baseUrl, provider);
        const endpoint = `${normalizedBaseUrl}/chat/completions`;

        const payload: Record<string, any> = {
          model: model,
          messages: [
            { role: 'system', content: promptInstructions },
            { role: 'user', content: `Please heal and format all LaTeX in these academic items. Return ONLY a valid JSON array matching the input structure:\n${JSON.stringify(items, null, 2)}` }
          ],
          temperature: 0.1,
          max_tokens: 8192,
        };

        const resAI = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(activeKey ? { 'Authorization': `Bearer ${activeKey}` } : {}),
            ...(provider === 'openrouter' ? {
              'HTTP-Referer': req.headers.origin || 'https://ais-dev-iuwo2zt3vdgdkwbrhidmyy-184499856098.europe-west3.run.app',
              'X-Title': 'Hermes LaTeX Healer'
            } : {})
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(25000),
        });

        if (!resAI.ok) {
          throw new Error(`AI Provider returned error ${resAI.status}`);
        }
        const data = await resAI.json();
        const content = data.choices?.[0]?.message?.content;
        if (!content) throw new Error("No content returned from AI provider.");
        const cleaned = content.replace(/```json\n?/, '').replace(/\n?```/, '').trim();
        const parsed = JSON.parse(cleaned);
        if (Array.isArray(parsed)) return parsed;
        if (parsed.items && Array.isArray(parsed.items)) return parsed.items;
        throw new Error("Unexpected JSON format from AI provider");
      };

      let healedResult: any[] | null = null;
      const isGemini = provider === 'gemini' || (config?.baseUrl && config.baseUrl.includes('generativelanguage.googleapis.com'));

      try {
        if (isGemini) {
          const keyToUse = apiKey || serverGeminiKey;
          if (keyToUse) {
            healedResult = await healWithGemini(keyToUse, model);
          }
        } else {
          healedResult = await healWithOpenAICompatible();
        }
      } catch (aiErr: any) {
        console.warn("Hermes AI LaTeX healing provider call failed, falling back to local healer:", aiErr?.message || aiErr);
      }

      // If AI succeeded and returned healed items:
      if (Array.isArray(healedResult) && healedResult.length > 0) {
        // Merge with original items to ensure all fields are preserved
        const idMap = new Map(healedResult.map((item: any) => [item.id, item]));
        const merged = items.map((orig: any) => {
          const healed = idMap.get(orig.id) || {};
          return {
            ...orig,
            ...healed,
            text: healed.text ? autoCorrectLatexSyntax(healed.text) : (orig.text ? autoCorrectLatexSyntax(orig.text) : orig.text),
            question: healed.question ? autoCorrectLatexSyntax(healed.question) : (orig.question ? autoCorrectLatexSyntax(orig.question) : orig.question),
            correctAnswer: healed.correctAnswer ? autoCorrectLatexSyntax(healed.correctAnswer) : (orig.correctAnswer ? autoCorrectLatexSyntax(orig.correctAnswer) : orig.correctAnswer),
            incorrectAnswers: Array.isArray(healed.incorrectAnswers) 
              ? healed.incorrectAnswers.map((a: string) => autoCorrectLatexSyntax(a))
              : (Array.isArray(orig.incorrectAnswers) ? orig.incorrectAnswers.map((a: string) => autoCorrectLatexSyntax(a)) : orig.incorrectAnswers),
            options: Array.isArray(healed.options)
              ? healed.options.map((a: string) => autoCorrectLatexSyntax(a))
              : (Array.isArray(orig.options) ? orig.options.map((a: string) => autoCorrectLatexSyntax(a)) : orig.options),
            explanation: healed.explanation ? autoCorrectLatexSyntax(healed.explanation) : (orig.explanation ? autoCorrectLatexSyntax(orig.explanation) : orig.explanation),
          };
        });
        return res.json({ success: true, items: merged, count: merged.length, engine: 'hermes-ai' });
      }

      // Fallback: Run our robust regex auto-corrector on every item
      const fallbackItems = items.map((item: any) => {
        if (item.type === 'note' || item.content) {
          const res = autoCorrectNoteContent(item.content);
          return {
            ...item,
            title: item.title ? autoCorrectLatexSyntax(item.title) : item.title,
            content: res.content,
          };
        }
        return autoCorrectQuestionData(item).data;
      });

      return res.json({ success: true, items: fallbackItems, count: fallbackItems.length, engine: 'local-healer' });
    } catch (globalErr: any) {
      console.error("Critical error in /api/hermes/heal-latex:", globalErr);
      return res.status(500).json({ error: globalErr.message || "Failed to heal LaTeX" });
    }
  });

  // Helper function to parse healed PLX question blocks containing ID="..." attributes
  function parsePLXQuestionBlocks(plxText: string): any[] {
    const results: any[] = [];
    if (!plxText || typeof plxText !== 'string') return results;

    const quesRegex = /<QUES(?:\s+ID\s*=\s*["']?([^"'>\s]+)["']?)?>([\s\S]*?)<\/QUES>/gi;
    let match: RegExpExecArray | null;

    while ((match = quesRegex.exec(plxText)) !== null) {
      const id = match[1] || '';
      const body = match[2].trim();

      // Extract COR
      let correctAnswer = '';
      const corAttrMatch = /<COR(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)'|\s*=\s*([^>\s]+))?\s*>/i.exec(body);
      if (corAttrMatch && (corAttrMatch[1] !== undefined || corAttrMatch[2] !== undefined || corAttrMatch[3] !== undefined)) {
        correctAnswer = (corAttrMatch[1] ?? corAttrMatch[2] ?? corAttrMatch[3] ?? '').trim();
      } else {
        const corTagMatch = /<COR>([\s\S]*?)<\/COR>/i.exec(body);
        if (corTagMatch) correctAnswer = corTagMatch[1].trim();
      }

      // Extract all INCs
      const incorrectAnswers: string[] = [];
      const incAttrRegex = /<INC(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)'|\s*=\s*([^>\s]+))?\s*>/gi;
      let incM: RegExpExecArray | null;
      while ((incM = incAttrRegex.exec(body)) !== null) {
        const val = (incM[1] ?? incM[2] ?? incM[3] ?? '').trim();
        if (val) incorrectAnswers.push(val);
      }
      if (incorrectAnswers.length === 0) {
        const incTagRegex = /<INC>([\s\S]*?)<\/INC>/gi;
        while ((incM = incTagRegex.exec(body)) !== null) {
          const val = incM[1].trim();
          if (val) incorrectAnswers.push(val);
        }
      }

      // Extract EXP
      let explanation = '';
      const expAttrMatch = /<EXP(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)'|\s*=\s*([^>\s]+))?\s*>/i.exec(body);
      if (expAttrMatch && (expAttrMatch[1] !== undefined || expAttrMatch[2] !== undefined || expAttrMatch[3] !== undefined)) {
        explanation = (expAttrMatch[1] ?? expAttrMatch[2] ?? expAttrMatch[3] ?? '').trim();
      } else {
        const expTagMatch = /<EXP>([\s\S]*?)<\/EXP>/i.exec(body);
        if (expTagMatch) explanation = expTagMatch[1].trim();
      }

      // Extract question text before the first answer tag
      const firstTagIndex = body.search(/<(COR|INC|EXP)\b/i);
      const rawQuestionText = firstTagIndex === -1 ? body : body.slice(0, firstTagIndex).trim();

      if (id) {
        const cleanedText = autoCorrectLatexSyntax(rawQuestionText);
        const cleanedCor = autoCorrectLatexSyntax(correctAnswer);
        const cleanedIncs = incorrectAnswers.map(a => autoCorrectLatexSyntax(a));
        const cleanedExp = explanation ? autoCorrectLatexSyntax(explanation) : '';

        results.push({
          id,
          text: cleanedText,
          question: cleanedText,
          correctAnswer: cleanedCor,
          incorrectAnswers: cleanedIncs,
          options: [cleanedCor, ...cleanedIncs],
          explanation: cleanedExp
        });
      }
    }
    return results;
  }

  // Hermes AI PLX Question Batch Healer (Powered by DeepSeek / Hermes configuration)
  app.post("/api/hermes/heal-plx", async (req, res) => {
    try {
      const { plx, config } = req.body || {};
      if (!plx || typeof plx !== 'string' || !plx.includes('<QUES')) {
        return res.json({ success: true, questions: [], count: 0 });
      }

      const provider = config?.provider || 'deepseek';
      let model = config?.model;
      if (!model) {
        model = provider === 'deepseek' ? 'deepseek-chat' : provider === 'groq' ? 'llama-3.3-70b-versatile' : provider === 'openrouter' ? 'deepseek/deepseek-chat' : 'deepseek-chat';
      }

      const rawKey = config?.apiKey || process.env.DEEPSEEK_API_KEY || '';
      const apiKey = rawKey?.toString().replace(/\s+/g, '').replace(/['"]/g, '').replace(/[\u200B-\u200D\uFEFF]/g, '') || '';

      const systemPrompt = `You are the Hermes Academic LaTeX Auto-Correction Engine on CoLearn.
Your objective is to fix and correct all broken, malformed, or unformatted LaTeX and mathematical expressions in the provided PLX document containing <QUES ID="..."> blocks according to standard PLX syntax.

CRITICAL REQUIREMENTS:
1. Return ONLY the valid <PLX> document containing all <QUES ID="..."> blocks. Do NOT output markdown fences (\`\`\`xml or \`\`\`plx) or conversational commentary.
2. PRESERVE EVERY <QUES ID="..."> tag with its exact ID attribute completely intact (e.g. <QUES ID="question_id">). Do not delete, rename, skip, or reorder any IDs.
3. Every mathematical formula, equation, variable, fraction, power, square root, Greek letter, calculus expression, and scientific symbol in the question text, <COR>, <INC>, and <EXP> tags MUST be written in valid LaTeX wrapped in single dollar signs $...$ for inline math (e.g. $x$, $E=mc^2$, $\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$, $\\alpha$, $\\beta$, $10^{-6}$) or double dollar signs $$...$$ for display equations.
4. Auto-close all unclosed dollar signs (e.g. "$x + 2 where x is..." -> "$x + 2$ where $x$ is...").
5. Fix bare fractions (e.g. "frac 1/2", "frac{1}{2}", "\\frac 1 2" without delimiters -> "$\\frac{1}{2}$").
6. Correct all piecewise functions and cases: ensure \\begin{cases} and \\end{cases} are matched and enclosed in $$ \\begin{cases} ... \\end{cases} $$.
7. Escape unescaped percent signs inside math formulas as \\%.
8. Balance all curly braces {} inside LaTeX macros.
9. Carefully verify and correct the mathematical syntax in both the questions and their respective correct and incorrect answer choices according to the PLX syntax without losing or corrupting any question records.`;

      const normalizedBaseUrl = normalizeOpenAIBaseUrl(config?.baseUrl, provider);
      const endpoint = `${normalizedBaseUrl}/chat/completions`;

      const payload: Record<string, any> = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Please heal and format all LaTeX in these PLX questions. Return ONLY the healed <PLX> document:\n\n${plx}` }
        ],
        temperature: 0.1,
        max_tokens: 8192,
      };

      let healedPlxText = '';
      try {
        const resAI = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
            ...(provider === 'openrouter' ? {
              'HTTP-Referer': req.headers.origin || 'https://ais-dev-iuwo2zt3vdgdkwbrhidmyy-184499856098.europe-west3.run.app',
              'X-Title': 'Hermes PLX LaTeX Healer'
            } : {})
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(60000),
        });

        if (resAI.ok) {
          const data = await resAI.json();
          const content = data.choices?.[0]?.message?.content;
          if (content) {
            healedPlxText = content.replace(/```(?:xml|plx|html)?\n?/gi, '').replace(/\n?```/g, '').trim();
          }
        } else {
          const errDetail = await resAI.text().catch(() => '');
          console.warn(`[Hermes PLX Heal] AI provider returned status ${resAI.status}: ${errDetail.slice(0, 300)}`);
        }
      } catch (callErr: any) {
        console.warn("[Hermes PLX Heal] AI call error, falling back to local PLX parser:", callErr?.message || callErr);
      }

      // Parse the returned PLX text
      let parsed = healedPlxText ? parsePLXQuestionBlocks(healedPlxText) : [];

      // If AI didn't return or was incomplete, fallback to parsing input PLX with local high-speed healer
      if (parsed.length === 0) {
        parsed = parsePLXQuestionBlocks(plx);
        return res.json({ success: true, questions: parsed, count: parsed.length, engine: 'local-healer' });
      }

      return res.json({ success: true, questions: parsed, count: parsed.length, engine: 'deepseek-hermes' });
    } catch (err: any) {
      console.error("Critical error in /api/hermes/heal-plx:", err);
      // Failsafe: parse input PLX locally
      const fallbackParsed = req.body?.plx ? parsePLXQuestionBlocks(req.body.plx) : [];
      return res.json({ success: true, questions: fallbackParsed, count: fallbackParsed.length, engine: 'local-failsafe' });
    }
  });

  // Multimodal Voice Transcription for Hermes Live Voice Calls
  app.post("/api/hermes/transcribe", async (req, res) => {
    const { audio, mimeType, config } = req.body || {};
    if (!audio || typeof audio !== 'string') {
      return res.status(400).json({ error: 'Audio base64 data is required' });
    }

    const cleanBase64 = audio.replace(/^data:audio\/[a-z0-9+-]+;base64,/, '').trim();
    const cleanMime = mimeType || 'audio/m4a';

    // 1. Try Groq Whisper if a Groq API key is provided or configured
    const candidateGroqKey =
      (config?.groqKey && String(config.groqKey).trim()) ||
      (config?.apiKey && String(config.apiKey).trim().startsWith('gsk_') ? String(config.apiKey).trim() : '') ||
      process.env.GROQ_API_KEY ||
      '';

    if (candidateGroqKey) {
      try {
        const audioBuffer = Buffer.from(cleanBase64, 'base64');
        const ext = cleanMime.includes('wav')
          ? 'wav'
          : cleanMime.includes('mp3') || cleanMime.includes('mpeg')
          ? 'mp3'
          : cleanMime.includes('webm')
          ? 'webm'
          : 'm4a';
        const form = new FormData();
        const blob = new Blob([audioBuffer], { type: cleanMime });
        form.append('file', blob, `speech.${ext}`);
        form.append('model', 'whisper-large-v3-turbo');
        form.append('response_format', 'json');
        form.append('language', 'en');

        const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${candidateGroqKey}`,
          },
          body: form as any,
        });

        if (groqRes.ok) {
          const data: any = await groqRes.json();
          if (typeof data?.text === 'string') {
            return res.json({ text: data.text.trim() });
          }
        } else {
          const errTxt = await groqRes.text().catch(() => '');
          console.warn('Groq Whisper transcribe error:', groqRes.status, errTxt);
        }
      } catch (groqErr: any) {
        console.warn('Groq Whisper transcribe exception:', groqErr?.message || groqErr);
      }
    }

    // 2. Try Gemini multimodal transcription
    const geminiKey =
      (config?.geminiKey && String(config.geminiKey).trim()) ||
      (config?.apiKey && String(config.apiKey).trim().startsWith('AIza') ? String(config.apiKey).trim() : '') ||
      process.env.GEMINI_API_KEY ||
      '';

    if (!geminiKey) {
      return res.status(400).json({ error: 'No speech transcription API key available' });
    }

    const transcribePrompt =
      "Listen carefully to this student asking a question in a voice call with their academic tutor. Transcribe the student's exact words. Output ONLY the transcribed text. Do NOT add quotes, markdown formatting, introductory labels, or commentary. If the recording is silence or inaudible, return an empty string.";

    const modelsToTry = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];

    for (const model of modelsToTry) {
      try {
        const aiGen = createGeminiClient(geminiKey);
        const thinkingConfig = getThinkingConfigForModel(model);
        const response = await aiGen.models.generateContent({
          model,
          contents: [
            {
              inlineData: {
                mimeType: cleanMime,
                data: cleanBase64,
              },
            },
            {
              text: transcribePrompt,
            },
          ],
          ...(thinkingConfig ? { config: { thinkingConfig } } : {}),
        });

        const text = (response.text || '').trim();
        return res.json({ text });
      } catch (err: any) {
        console.warn(`Error in /api/hermes/transcribe with model ${model}:`, err?.message || err);
      }
    }

    return res.status(500).json({ error: 'Failed to transcribe audio after trying available models.' });
  });

  app.get("/api/video-stream/:id", async (req, res) => {
    const fileId = String(req.params.id || "").trim();
    if (!/^[a-zA-Z0-9_-]{10,128}$/.test(fileId)) {
      return res.status(400).send("Invalid Google Drive file ID");
    }

    try {
      const gdUrl = `https://drive.google.com/uc?id=${encodeURIComponent(fileId)}&export=download`;

      const requestHeaders: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
      };

      const gdRes = await fetch(gdUrl, {
        headers: requestHeaders,
        redirect: 'follow',
      });

      const contentType = gdRes.headers.get('content-type') || '';

      // If Google Drive returns HTML, resolve the virus confirmation screen forwarding Drive cookies
      if (contentType.includes('text/html')) {
        const htmlText = await gdRes.text();
        const confirmTokenMatch =
          htmlText.match(/confirm=([^&"\s]+)/) ||
          htmlText.match(/id="confirm"[^>]*value="([^"]+)"/) ||
          htmlText.match(/name="confirm"[^>]*value="([^"]+)"/);

        if (confirmTokenMatch) {
          const token = confirmTokenMatch[1];
          const confirmUrl = `https://drive.google.com/uc?export=download&confirm=${encodeURIComponent(token)}&id=${encodeURIComponent(fileId)}`;
          const setCookies = (gdRes.headers as any).getSetCookie?.() as string[] | undefined;
          const cookieHeader = Array.isArray(setCookies) && setCookies.length
            ? setCookies.map((c) => c.split(';')[0]).join('; ')
            : gdRes.headers.get('set-cookie')?.split(',')[0]?.split(';')[0] || '';
          if (cookieHeader) {
            const confirmedRes = await fetch(confirmUrl, {
              headers: { ...requestHeaders, Cookie: cookieHeader },
              redirect: 'follow',
            });
            if (confirmedRes.ok && !(confirmedRes.headers.get('content-type') || '').includes('text/html') && confirmedRes.url) {
              return res.redirect(confirmedRes.url);
            }
          }
          return res.redirect(confirmUrl);
        } else {
          return res.redirect(gdUrl);
        }
      }

      return res.redirect(gdRes.url);
    } catch (err: any) {
      console.error("Error streaming Google Drive file:", err);
      return res.redirect(`https://drive.google.com/uc?id=${encodeURIComponent(fileId)}&export=download`);
    }
  });

  // Direct Static Downloads Route for APKs
  const downloadsDir = path.join(process.cwd(), "public", "downloads");
  if (!fs.existsSync(downloadsDir)) {
    fs.mkdirSync(downloadsDir, { recursive: true });
  }
  app.use("/downloads", express.static(downloadsDir));

  // GitHub Release Asset Proxy Upload Endpoint (Bypasses browser CORS for uploads.github.com; Admin Level 4/5 only)
  app.post(
    "/api/admin/upload-github-release",
    express.raw({ limit: "500mb", type: "*/*" }),
    async (req, res) => {
      try {
        const user = await requireAuthenticatedUser(req);
        if (!user.isAdmin) {
          return res.status(403).json({ error: "Level 4 or Level 5 administrator privileges required." });
        }

        const owner = (req.query.owner as string)?.trim();
        const repo = (req.query.repo as string)?.trim();
        const tag = (req.query.tag as string)?.trim();
        const token = (req.query.token as string)?.trim();
        const fileName = ((req.query.fileName as string)?.trim() || `colearn-${tag}.apk`).replace(/[^a-zA-Z0-9._-]/g, "_");

        if (!owner || !repo || !tag || !token) {
          return res.status(400).json({ error: "Missing required query parameters (owner, repo, tag, token)." });
        }
        if (!/^[a-zA-Z0-9._-]+$/.test(owner) || !/^[a-zA-Z0-9._-]+$/.test(repo) || !/^[a-zA-Z0-9._-]+$/.test(tag)) {
          return res.status(400).json({ error: "Invalid owner, repo, or tag format." });
        }

        // 1. Fetch or create release
        const releaseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(tag)}`;

        let releaseRes = await fetch(releaseUrl, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/vnd.github+json',
            'User-Agent': 'CoLearn-App-Server'
          }
        });

        let release: any;
        if (releaseRes.ok) {
          release = await releaseRes.json();
        } else if (releaseRes.status === 404) {
          const createRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Accept': 'application/vnd.github+json',
              'Content-Type': 'application/json',
              'User-Agent': 'CoLearn-App-Server'
            },
            body: JSON.stringify({
              tag_name: tag,
              name: `CoLearn Mobile ${tag}`,
              body: `CoLearn Mobile Release ${tag}`,
              draft: false,
              prerelease: false,
            })
          });

          if (!createRes.ok) {
            const errData = await createRes.json().catch(() => ({}));
            return res.status(createRes.status).json({
              error: errData.message || `Failed to create release on GitHub (${createRes.status}). Verify repository permissions and PAT scopes.`,
              detail: errData
            });
          }
          release = await createRes.json();
        } else {
          const errData = await releaseRes.json().catch(() => ({}));
          return res.status(releaseRes.status).json({
            error: errData.message || `GitHub API error (${releaseRes.status})`,
            detail: errData
          });
        }

        if (!release || !release.upload_url) {
          return res.status(500).json({ error: "Invalid release response from GitHub API" });
        }

        // 2. Remove existing conflicting asset if present
        if (release.assets && Array.isArray(release.assets)) {
          const existingAsset = release.assets.find((a: any) => a.name === fileName);
          if (existingAsset) {
            await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/assets/${existingAsset.id}`, {
              method: 'DELETE',
              headers: {
                'Authorization': `Bearer ${token}`,
                'Accept': 'application/vnd.github+json',
                'User-Agent': 'CoLearn-App-Server'
              }
            });
          }
        }

        // 3. Validate upload URL stays on github.com and upload asset
        const baseUrl = String(release.upload_url).replace(/\{.*?\}/, '');
        const parsedUpload = new URL(baseUrl);
        if (parsedUpload.protocol !== 'https:' || !parsedUpload.hostname.endsWith('github.com')) {
          return res.status(400).json({ error: "Unexpected GitHub upload URL host." });
        }
        const uploadEndpoint = `${baseUrl}?name=${encodeURIComponent(fileName)}`;

        let fileBuffer: Buffer;
        if (Buffer.isBuffer(req.body) && req.body.length > 0) {
          fileBuffer = req.body;
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(chunk);
          }
          fileBuffer = Buffer.concat(chunks);
        }

        const ghUploadRes = await fetch(uploadEndpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/vnd.android.package-archive',
            'Content-Length': fileBuffer.length.toString(),
            'User-Agent': 'CoLearn-App-Server'
          },
          body: fileBuffer
        });

        const responseText = await ghUploadRes.text();
        let responseJson: any = {};
        try {
          responseJson = JSON.parse(responseText);
        } catch {
          responseJson = { raw: responseText };
        }

        if (ghUploadRes.ok) {
          return res.json({
            success: true,
            downloadUrl: responseJson.browser_download_url,
            asset: responseJson
          });
        } else {
          return res.status(ghUploadRes.status).json({
            error: responseJson.message || `GitHub Release asset upload failed (${ghUploadRes.status})`,
            detail: responseJson
          });
        }
      } catch (err: any) {
        console.error("[GitHub Proxy EXCEPTION]:", err);
        return res.status(err?.statusCode || 500).json({ error: err.message || "Internal server error during GitHub upload proxy." });
      }
    }
  );

  // High-Capacity Direct APK Upload Endpoint (up to 200MB; Admin Level 4/5 only)
  app.post("/api/admin/upload-apk", async (req, res) => {
    try {
      const user = await requireAuthenticatedUser(req);
      if (!user.isAdmin) {
        return res.status(403).json({ error: "Level 4 or Level 5 administrator privileges required." });
      }

      const rawFileName = (req.query.fileName as string) || `colearn-release-${Date.now()}.apk`;
      const sanitizedName = path.basename(rawFileName).replace(/[^a-zA-Z0-9_.-]/g, "_");
      const targetFilePath = path.join(downloadsDir, sanitizedName);
      if (!targetFilePath.startsWith(downloadsDir)) {
        return res.status(400).json({ error: "Invalid file path." });
      }

      const writeStream = fs.createWriteStream(targetFilePath);
      req.pipe(writeStream);

      writeStream.on("finish", () => {
        const protocol = req.headers["x-forwarded-proto"] || req.protocol || "https";
        const host = req.get("host") || "localhost:3000";
        const downloadUrl = `${protocol}://${host}/downloads/${sanitizedName}`;
        console.log(`[APK Upload] Saved ${sanitizedName} to ${targetFilePath}`);
        res.json({ success: true, downloadUrl, fileName: sanitizedName });
      });

      writeStream.on("error", (err) => {
        console.error("APK Upload Stream Error:", err);
        res.status(500).json({ error: "Failed to write APK file to server disk" });
      });
    } catch (err: any) {
      console.error("APK Upload Handler Error:", err);
      res.status(err?.statusCode || 500).json({ error: err.message || "Server error handling APK upload" });
    }
  });

  // Enable gzip compression for frontend JS/CSS/HTML assets (never touches /api/* SSE or /downloads/*)
  const frontendCompression = compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/downloads/")) {
        return false;
      }
      return compression.filter(req, res);
    },
  });

  // Vite middleware for development (initialized concurrently so the HTTP server binds immediately)
  if (process.env.NODE_ENV !== "production") {
    app.use((req, res, next) => {
      if (req.path.startsWith("/node_modules/.vite/deps/") && req.query.v) {
        res.setHeader("Cache-Control", "public, max-age=86400");
      }
      next();
    });
    app.use(frontendCompression);
    const viteReadyPromise = import("vite").then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: process.env.DISABLE_HMR === "true" ? false : { server },
          ...(process.env.DISABLE_HMR === "true" ? { ws: false } : {}),
        },
        appType: "spa",
      })
    );
    viteReadyPromise.catch((err) => {
      console.error("Failed to initialize Vite dev server:", err);
    });
    app.use(async (req, res, next) => {
      try {
        const vite = await viteReadyPromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    // In production we serve compressed static assets from the compiled dist directory
    app.use(frontendCompression);
    const distPath = path.join(process.cwd(), "dist");
    const assetsPath = path.join(distPath, "assets");
    app.use(
      "/assets",
      express.static(assetsPath, {
        maxAge: "1y",
        immutable: true,
      })
    );
    // Never return index.html (text/html) for missing hashed JS/CSS chunks
    app.use("/assets", (_req, res) => {
      res.status(404).type("text/plain").send("Asset not found");
    });
    app.use(
      express.static(distPath, {
        index: false,
        maxAge: "1h",
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          }
        },
      })
    );
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/downloads/")) {
        return next();
      }
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.on("error", (err: any) => {
    console.error(`Server failed to listen on port ${PORT}:`, err);
    process.exit(1);
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
    // Start Takano Pay background IMAP scanning daemon asynchronously after port is open
    getEmailWorker()
      .then((worker) => worker.start())
      .catch((err) => {
        console.warn("Background email worker start issue:", err.message);
      });
  });
}

startServer().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});
