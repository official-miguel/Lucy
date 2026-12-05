/**
 * Live voice assistant server (Gemini API).
 *
 * Serves the single-page app in ./public and exposes:
 *   GET  /api/config   models the page may choose from
 *   POST /api/chat     { messages: [{role, content}], model, interruptedReply? }
 *                      -> text/event-stream
 *
 * The Gemini API key stays on this server (read from .env). The browser only
 * ever receives text.
 *
 * Event stream format (one JSON object per SSE "data:" line):
 *   { type: "text",  text: "..." }        a chunk of reply text
 *   { type: "done",  stopReason: "STOP" } reply finished
 *   { type: "error", code, message }      something went wrong
 */

"use strict";

require("dotenv").config({ quiet: true });

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const https = require("node:https");
const express = require("express");
const selfsigned = require("selfsigned");
const { GoogleGenAI, ApiError } = require("@google/genai");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT = toPort(process.env.PORT, 3000);
const HTTPS_PORT = toPort(process.env.HTTPS_PORT, 3443);
const HOST = process.env.HOST || "0.0.0.0";

/**
 * Used only if the live model list can't be fetched from Google at startup.
 * Override with GEMINI_MODELS=comma,separated,ids in .env.
 */
const FALLBACK_MODELS = (process.env.GEMINI_MODELS || "gemini-3.1-flash-lite,gemini-3.5-flash-lite,gemini-3.5-flash,gemini-3-flash-preview")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * Preferred default models, fastest first (measured time to first word, Dec 2026:
 * 3.1 Flash Lite ~1.4-2 s, 3.5 Flash Lite ~2.5-4 s). DEFAULT_MODEL in .env wins over this.
 */
const FAST_DEFAULTS = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"];

/**
 * Text-to-speech: Gemini's natural voices, for the "Gemini voice" option.
 * Tried in order; the next is used if one is busy or out of quota.
 */
const TTS_MODELS = (process.env.TTS_MODELS || "gemini-3.8-flash-lite-tts,gemini-3.8-flash-tts,gemini-3.1-flash-tts-preview")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

/** A selection of Gemini's prebuilt voices, with a short description of each. */
const TTS_VOICES = [
  { id: "Kore", label: "Kore (calm, female)" },
  { id: "Aoede", label: "Aoede (breezy, female)" },
  { id: "Sulafat", label: "Sulafat (warm, female)" },
  { id: "Leda", label: "Leda (youthful, female)" },
  { id: "Zephyr", label: "Zephyr (bright, female)" },
  { id: "Puck", label: "Puck (upbeat, male)" },
  { id: "Charon", label: "Charon (informative, male)" },
  { id: "Achird", label: "Achird (friendly, male)" },
  { id: "Orus", label: "Orus (firm, male)" },
  { id: "Fenrir", label: "Fenrir (excitable, male)" },
];
const TTS_VOICE_IDS = new Set(TTS_VOICES.map((v) => v.id));
const MAX_TTS_CHARS = 1500;

/** Optional override for Gemini 3+ thinking depth: MINIMAL | LOW | MEDIUM | HIGH. */
const THINKING_LEVEL = ["MINIMAL", "LOW", "MEDIUM", "HIGH"].includes((process.env.THINKING_LEVEL || "").toUpperCase())
  ? process.env.THINKING_LEVEL.toUpperCase()
  : "";

const SYSTEM_PROMPT =
  "You are a voice assistant. Reply in short, natural, spoken sentences. " +
  "No markdown, no bullet points, no emojis, no code blocks, no URLs read out. " +
  "Start with a very short first sentence. " +
  "Keep answers under 4 sentences unless I ask for more.";

/** Request limits, so a stray client cannot send something huge. */
const MAX_MESSAGES = 200;
const MAX_CHARS_PER_MESSAGE = 8000;

/** Finish reasons that mean the reply was blocked rather than finished. */
const BLOCKED_FINISH = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);

/** True when running as a Vercel Function (Vercel sets this variable). */
const ON_VERCEL = !!process.env.VERCEL;
const HAS_KEY = !!process.env.GEMINI_API_KEY;

if (!HAS_KEY) {
  console.error(
    ON_VERCEL
      ? "Missing GEMINI_API_KEY. Add it in Vercel: Project > Settings > Environment Variables, then redeploy."
      : "\n  Missing GEMINI_API_KEY.\n" +
          "  Get a key at https://aistudio.google.com/apikey, copy .env.example to .env,\n" +
          "  paste the key into it, then run npm start again.\n"
  );
  // Locally there's no point running without a key. On Vercel, keep the
  // function alive so the page loads and explains the problem instead of crashing.
  if (!ON_VERCEL) process.exit(1);
}

const ai = HAS_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;

/** Replaced by the live list from Google on first use (see ensureModels). */
let MODELS = FALLBACK_MODELS.map((id) => ({ id, label: labelFor(id) }));
let DEFAULT_MODEL = pickDefault(MODELS.map((m) => m.id));

/** Fetches the model list once per server instance; later calls reuse the result. */
let modelsReady = null;
function ensureModels() {
  if (!HAS_KEY) return Promise.resolve();
  if (!modelsReady) modelsReady = loadModels();
  return modelsReady;
}

// ---------------------------------------------------------------------------
// HTTP app
// ---------------------------------------------------------------------------

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "512kb" }));

// Basic hardening headers. Microphone is allowed for this origin only.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "microphone=(self)");
  next();
});

// Locally Express serves ./public. On Vercel, ./public is served by Vercel's CDN
// and express.static is ignored, so "/" is handled explicitly below.
const PUBLIC_DIR = path.join(__dirname, "public");
app.use(express.static(PUBLIC_DIR, { extensions: ["html"] }));
app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"), (err) => {
    if (err && !res.headersSent) res.redirect(302, "/index.html");
  });
});

/** Lets the page build its model dropdown. */
app.get("/api/config", async (req, res) => {
  await ensureModels();
  res.json({ models: MODELS, defaultModel: DEFAULT_MODEL, ready: HAS_KEY, ttsVoices: HAS_KEY ? TTS_VOICES : [] });
});

/**
 * Reads text aloud with a natural Gemini voice.
 *   POST /api/tts { text, voice }  ->  raw audio, 16-bit little-endian PCM, mono
 * The sample rate is in the X-Sample-Rate header. Audio is streamed as Gemini
 * produces it, so the browser can start playing before the whole clip exists.
 */
app.post("/api/tts", async (req, res) => {
  if (!HAS_KEY) {
    res.status(503).json({ error: "no key" });
    return;
  }
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, MAX_TTS_CHARS) : "";
  const voice = TTS_VOICE_IDS.has(req.body?.voice) ? req.body.voice : "Kore";
  if (!text) {
    res.status(400).json({ error: "text is required" });
    return;
  }

  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  let lastErr = null;
  for (const model of TTS_MODELS) {
    let sentAudio = false;
    try {
      const stream = await ai.models.generateContentStream({
        model,
        contents: [{ role: "user", parts: [{ text }] }],
        config: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          abortSignal: abort.signal,
        },
      });
      for await (const chunk of stream) {
        if (abort.signal.aborted) return;
        for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
          const data = part.inlineData?.data;
          if (!data) continue;
          if (!res.headersSent) {
            const rate = /rate=(\d+)/i.exec(part.inlineData.mimeType || "")?.[1] || "24000";
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Cache-Control": "no-store",
              "X-Sample-Rate": rate,
              "X-Accel-Buffering": "no",
            });
          }
          sentAudio = true;
          res.write(Buffer.from(data, "base64"));
        }
      }
      if (sentAudio) {
        res.end();
        return;
      }
      lastErr = new Error(`${model} returned no audio`);
    } catch (err) {
      if (abort.signal.aborted) return;
      if (sentAudio) {
        // Part of the clip already went out; end it rather than splice in another voice.
        res.end();
        return;
      }
      lastErr = err;
      if (!isRetryable(err) && !(err instanceof ApiError && err.status === 400)) break;
      console.warn(`[tts] ${model}: ${shortReason(err)}; trying the next voice model`);
    }
  }
  console.error(`[tts] failed: ${shortReason(lastErr)}`);
  if (!res.headersSent) res.status(502).json({ error: describeError(lastErr).code });
  else res.end();
});

app.post("/api/chat", async (req, res) => {
  if (!HAS_KEY) {
    // Reply in the normal event format so the page speaks a clear apology.
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.end(`data: ${JSON.stringify({ type: "error", code: "auth", message: "The server has no GEMINI_API_KEY set." })}\n\n`);
    return;
  }
  // Refresh the model list in the background; never make a reply wait for it.
  ensureModels();

  // ---- 1. Validate input -------------------------------------------------
  const model = MODELS.some((m) => m.id === req.body?.model) ? req.body.model : DEFAULT_MODEL;
  let contents;
  try {
    contents = toGeminiContents(sanitizeMessages(req.body?.messages));
  } catch (err) {
    res.status(400).json({ error: err.message });
    return;
  }

  // When the user cut off the previous reply part-way and kept talking, the
  // browser re-sends their whole (merged) message and tells us what they had
  // already heard. Gemini takes that as extra system instruction.
  const heard =
    typeof req.body?.interruptedReply === "string"
      ? req.body.interruptedReply.trim().slice(0, MAX_CHARS_PER_MESSAGE)
      : "";
  const systemInstruction = heard
    ? SYSTEM_PROMPT +
      "\n\nYou had started answering an earlier version of the user's latest message, and they heard this much " +
      `before they interrupted to add more: "${heard}". ` +
      "Answer their complete message now. Do not repeat what they already heard unless it is needed."
    : SYSTEM_PROMPT;

  // ---- 2. Open the event stream -----------------------------------------
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // stop proxies from buffering text
  res.flushHeaders();

  const send = (payload) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // If the browser aborts (the user started talking), stop generating.
  // Listen on `res`, not `req`: `req` emits "close" as soon as the body is read.
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  // ---- 3. Stream from Gemini, falling back to other fast models ----------
  // Until the first word has been sent we can still quietly switch models:
  // when one is overloaded (503), rate-limited (429), retired (404) or simply
  // too slow to start, the next one is tried. After that, the reply is committed.
  let sentText = false;

  /** One attempt on one model. Throws on failure; returns normally when done. */
  const attempt = async (tryModel, thinkingConfig) => {
    const local = new AbortController();
    const onAbort = () => local.abort();
    abort.signal.addEventListener("abort", onAbort);
    // Voice can't wait long for the first word. If nothing arrives in time, give up on this model.
    const slow = setTimeout(() => local.abort(new SlowStartError()), FIRST_TEXT_TIMEOUT_MS);

    try {
      const config = { systemInstruction, abortSignal: local.signal };
      if (thinkingConfig) config.thinkingConfig = thinkingConfig;
      const stream = await ai.models.generateContentStream({ model: tryModel, contents, config });
      let finishReason = null;

      for await (const chunk of stream) {
        if (abort.signal.aborted) return;
        if (chunk.promptFeedback?.blockReason) {
          send({ type: "error", code: "refusal", message: "The request was blocked." });
          return;
        }
        const text = chunk.text;
        if (text) {
          if (!sentText) clearTimeout(slow);
          sentText = true;
          send({ type: "text", text });
        }
        const reason = chunk.candidates?.[0]?.finishReason;
        if (reason) finishReason = reason;
      }

      if (BLOCKED_FINISH.has(finishReason)) {
        send({ type: "error", code: "refusal", message: "The reply was blocked." });
      } else if (!sentText) {
        send({ type: "error", code: "empty", message: "The model returned no text." });
      } else {
        send({ type: "done", stopReason: finishReason });
      }
    } catch (err) {
      // Turn our own timeout abort into a recognisable error.
      if (local.signal.reason instanceof SlowStartError && !abort.signal.aborted) throw local.signal.reason;
      throw err;
    } finally {
      clearTimeout(slow);
      abort.signal.removeEventListener("abort", onAbort);
    }
  };

  /** All attempts for one model: adjusts the thinking setting if the model rejects it. */
  const tryModelWithThinking = async (tryModel) => {
    let thinking = thinkingFor(tryModel);
    for (;;) {
      try {
        await attempt(tryModel, thinking);
        if (sentText) rememberThinking(tryModel, thinking);
        return;
      } catch (err) {
        const thinkingRejected =
          err instanceof ApiError && err.status === 400 && /think/i.test(err.message || "") && !sentText;
        if (!thinkingRejected || abort.signal.aborted || !thinking) throw err;
        thinking = weakerThinking(thinking); // MINIMAL -> LOW -> no setting
        console.warn(`[chat] ${tryModel} rejected that thinking setting; trying ${JSON.stringify(thinking)}`);
      }
    }
  };

  let lastErr = null;
  try {
    for (const tryModel of fallbackChain(model)) {
      try {
        await tryModelWithThinking(tryModel);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (abort.signal.aborted || sentText || !isRetryable(err)) break;
        if (err instanceof ApiError && err.status === 404) dropModel(tryModel);
        console.warn(`[chat] ${tryModel}: ${shortReason(err)}; trying another model`);
      }
    }
    if (lastErr && !abort.signal.aborted && lastErr?.name !== "AbortError") {
      const info = describeError(lastErr);
      console.error(`[chat] ${info.code}: ${shortReason(lastErr)}`);
      send({ type: "error", ...info });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

// ---------------------------------------------------------------------------
// Model fallback helpers
// ---------------------------------------------------------------------------

/** How long a model may take to produce its first word before we try another. */
const FIRST_TEXT_TIMEOUT_MS = toPort(process.env.FIRST_TEXT_TIMEOUT_MS, 12000) || 12000;
/** Most models tried for one reply. */
const MAX_MODEL_ATTEMPTS = 3;

class SlowStartError extends Error {
  constructor() {
    super("no reply text in time");
    this.name = "SlowStartError";
  }
}

/** Errors worth trying a different model for. */
function isRetryable(err) {
  if (err instanceof SlowStartError) return true;
  if (err instanceof ApiError) return [404, 429, 500, 502, 503, 504].includes(err.status);
  return false;
}

/**
 * Requested model first, then the default, then Flash Lite models (quick and
 * usually less busy), then other Flash models. Stable models before previews.
 */
function fallbackChain(requested) {
  const ids = MODELS.map((m) => m.id);
  const stableFirst = (list) => [...list.filter((id) => !/preview/.test(id)), ...list.filter((id) => /preview/.test(id))];
  const lite = stableFirst(ids.filter((id) => /flash-lite/.test(id)));
  const flash = stableFirst(ids.filter((id) => /flash/.test(id) && !/flash-lite/.test(id)));
  const chain = [requested, DEFAULT_MODEL, ...lite, ...flash].filter((id, i, a) => id && a.indexOf(id) === i);
  return chain.slice(0, MAX_MODEL_ATTEMPTS);
}

/** A model Google says is gone: stop offering it. */
function dropModel(id) {
  const before = MODELS.length;
  MODELS = MODELS.filter((m) => m.id !== id);
  if (MODELS.length !== before) {
    if (DEFAULT_MODEL === id) DEFAULT_MODEL = pickDefault(MODELS.map((m) => m.id));
    console.warn(`[models] removed ${id} (not available to this key)`);
  }
}

/** Remembers which thinking setting each model accepted, to skip failed tries next time. */
const acceptedThinking = new Map();
function rememberThinking(model, thinking) {
  acceptedThinking.set(model, thinking);
}

/** MINIMAL -> LOW -> none. Budgets (Gemini 2.5) go straight to none. */
function weakerThinking(t) {
  if (t && t.thinkingLevel === "MINIMAL") return { thinkingLevel: "LOW" };
  return null;
}

/** Google wraps its JSON error inside the message; pull out the readable part. */
function shortReason(err) {
  const m = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(err?.message || "");
  return (m ? m[1].replace(/\\n|\\"/g, " ") : err?.message || String(err)).slice(0, 200);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Keeps replies fast. Voice needs a quick first word more than deep reasoning.
 *  - Gemini 3 and later: thinkingLevel (MINIMAL on Flash, LOW on Pro).
 *  - Gemini 2.5: thinkingBudget (0 = off on Flash; Pro can't turn it off, 128 is its minimum).
 *  - Older or unknown models: leave the default.
 */
function thinkingFor(model) {
  if (acceptedThinking.has(model)) return acceptedThinking.get(model);
  const m = /^gemini-(\d+)(?:\.(\d+))?/.exec(model);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2] || 0);
  const isPro = /-pro/.test(model);

  if (major >= 3) {
    let level = THINKING_LEVEL || (isPro ? "LOW" : "MINIMAL");
    if (isPro && (level === "MINIMAL" || level === "MEDIUM")) level = "LOW"; // Pro accepts LOW/HIGH only
    return { thinkingLevel: level };
  }
  if (major === 2 && minor === 5) {
    return { thinkingBudget: isPro ? 128 : 0 };
  }
  return null;
}

/**
 * Checks the history from the browser and returns a clean copy:
 * string content only, roles alternate, starts and ends with the user.
 */
function sanitizeMessages(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("messages must be a non-empty array");
  }
  if (input.length > MAX_MESSAGES) {
    throw new Error(`too many messages (max ${MAX_MESSAGES})`);
  }

  const out = [];
  for (const m of input) {
    if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
    if (typeof m.content !== "string") continue;
    const text = m.content.trim().slice(0, MAX_CHARS_PER_MESSAGE);
    if (!text) continue;

    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content += "\n" + text; // two turns in a row from the same side: merge
    } else {
      out.push({ role: m.role, content: text });
    }
  }

  while (out.length && out[0].role !== "user") out.shift();
  while (out.length && out[out.length - 1].role !== "user") out.pop();

  if (out.length === 0) throw new Error("no user message to answer");
  return out;
}

/** Browser roles (user/assistant) -> Gemini Content objects (user/model). */
function toGeminiContents(messages) {
  return messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
}

/** Turns an SDK error into a short code the browser can act on. */
function describeError(err) {
  if (err instanceof ApiError) {
    const msg = err.message || "";
    if (/api key/i.test(msg) || err.status === 401 || err.status === 403) {
      return { code: "auth", message: "The server's Gemini API key was rejected." };
    }
    if (err.status === 404) return { code: "model", message: "That model is not available." };
    if (err.status === 429) return { code: "rate_limit", message: "Too many requests or quota used up. Wait a moment." };
    if (err.status === 400) return { code: "bad_request", message: "The request was not accepted." };
    if (err.status >= 500) return { code: "server", message: "The Gemini service had a problem." };
    return { code: "api", message: "The Gemini service returned an error." };
  }
  if (err instanceof TypeError || /fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT/i.test(err?.message || "")) {
    return { code: "network", message: "Could not reach the Gemini service." };
  }
  return { code: "unknown", message: "Something went wrong on the server." };
}

/** "gemini-3-flash-preview" -> "Gemini 3 Flash (preview)" */
function labelFor(id) {
  const preview = /-preview/.test(id);
  const base = id
    .replace(/^models\//, "")
    .replace(/-preview.*$/, "")
    .replace(/-\d{2}-\d{4}$|-\d{3}$/, "")
    .split("-")
    .map((w) => (/^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1)))
    .join(" ");
  return preview ? `${base} (preview)` : base;
}

/** Version number for sorting newest first: "gemini-3.5-flash" -> 3.5 */
function versionOf(id) {
  const m = /^gemini-(\d+(?:\.\d+)?)/.exec(id);
  return m ? Number(m[1]) : 0;
}

/**
 * DEFAULT_MODEL from .env if available. Otherwise the newest stable Flash Lite
 * (fastest first word, which matters most for voice), then any Flash, then the first model.
 */
function pickDefault(ids) {
  if (ids.includes(process.env.DEFAULT_MODEL)) return process.env.DEFAULT_MODEL;
  const fast = FAST_DEFAULTS.find((id) => ids.includes(id));
  if (fast) return fast;
  return (
    ids.find((id) => /-flash-lite$/.test(id)) ||
    ids.find((id) => /-flash$/.test(id)) ||
    ids.find((id) => /flash/.test(id)) ||
    ids[0]
  );
}

/**
 * Asks Google which text models this key can use, so the dropdown never
 * offers a retired model. Keeps chat-capable Gemini models only.
 */
async function loadModels() {
  try {
    const pager = await ai.models.list({ config: { pageSize: 200 } });
    const found = [];
    for await (const m of pager) {
      const id = (m.name || "").replace(/^models\//, "");
      const actions = m.supportedActions || [];
      if (!/^gemini-\d/.test(id)) continue;
      if (actions.length && !actions.includes("generateContent")) continue;
      // Skip image, speech, embedding, live-audio and other special-purpose variants.
      if (/image|tts|audio|live|embed|vision|robotics|computer|exp|thinking|lite-preview-\d|-\d{3}$|-\d{2}-\d{4}$|latest/.test(id)) continue;
      if (!/-(flash|pro|flash-lite)(-preview)?$/.test(id)) continue;
      found.push(id);
    }
    if (found.length) {
      found.sort((a, b) => versionOf(b) - versionOf(a) || rank(a) - rank(b));
      MODELS = found.map((id) => ({ id, label: labelFor(id) }));
      DEFAULT_MODEL = pickDefault(found);
    }
  } catch (err) {
    if (/api key/i.test(err.message || "")) {
      console.warn("\n  WARNING: Google rejected GEMINI_API_KEY. Check the key in .env (https://aistudio.google.com/apikey).");
    } else {
      console.warn(`\n  Could not fetch the model list (${err.message}).`);
    }
    console.warn("  Using the built-in model list for now.");
  }
}
function rank(id) {
  if (/flash-lite/.test(id)) return 1;
  if (/flash/.test(id)) return 0;
  return 2; // pro
}

function toPort(value, fallback) {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isInteger(n) && n >= 0 && n < 65536 ? n : fallback;
}

/** IPv4 addresses of this machine on the local network (for the phone URL). */
function lanAddresses() {
  const list = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces ?? []) {
      if (i.family === "IPv4" && !i.internal) list.push(i.address);
    }
  }
  return list;
}

/**
 * Loads ./cert/key.pem + cert.pem, creating a self-signed pair the first
 * time (and again if this machine's LAN address changed since).
 */
async function loadOrCreateCert() {
  const dir = path.join(__dirname, "cert");
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  const ipsPath = path.join(dir, "ips.json");
  const ips = lanAddresses();

  const cached =
    fs.existsSync(keyPath) &&
    fs.existsSync(certPath) &&
    fs.existsSync(ipsPath) &&
    JSON.stringify(JSON.parse(fs.readFileSync(ipsPath, "utf8")).sort()) ===
      JSON.stringify([...ips].sort());

  if (!cached) {
    const notAfter = new Date();
    notAfter.setFullYear(notAfter.getFullYear() + 1);
    const pems = await selfsigned.generate([{ name: "commonName", value: "localhost" }], {
      keySize: 2048,
      algorithm: "sha256",
      notAfterDate: notAfter,
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
        { name: "extKeyUsage", serverAuth: true },
        {
          name: "subjectAltName",
          altNames: [
            { type: 2, value: "localhost" },
            { type: 7, ip: "127.0.0.1" },
            ...ips.map((ip) => ({ type: 7, ip })),
          ],
        },
      ],
    });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(keyPath, pems.private);
    fs.writeFileSync(certPath, pems.cert);
    fs.writeFileSync(ipsPath, JSON.stringify(ips));
  }

  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  await ensureModels();

  http.createServer(app).listen(PORT, HOST, () => {
    console.log(`\n  Voice assistant running (Gemini)`);
    console.log(`  On this computer:  http://localhost:${PORT}`);
    console.log(`  Default model: ${DEFAULT_MODEL}  (${MODELS.length} available)`);
  });

  if (HTTPS_PORT > 0) {
    const creds = await loadOrCreateCert();
    https.createServer(creds, app).listen(HTTPS_PORT, HOST, () => {
      for (const ip of lanAddresses()) {
        console.log(`  On your phone:     https://${ip}:${HTTPS_PORT}`);
      }
      console.log(`  (The phone will warn that the certificate is self-signed. Tap Advanced > Proceed.)\n`);
    });
  }
}

// On Vercel the platform runs the exported app as a function: no listening,
// no certificate files (its file system is read-only, and it serves HTTPS itself).
// Locally, `node server.js` starts the HTTP and HTTPS servers.
if (!ON_VERCEL && require.main === module) {
  main().catch((err) => {
    console.error("Failed to start:", err);
    process.exit(1);
  });
}

module.exports = app;
