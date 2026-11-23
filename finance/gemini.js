// Small Google Gemini client (no extra packages: uses Node's built-in fetch).
//
// .env settings:
//   GEMINI_API_KEY=...                (free key from https://aistudio.google.com/apikey)
//   GEMINI_MODEL=gemini-3.6-flash     (optional; any Flash model on the free tier)
//   GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite  (optional; used when the main model is busy)
//
// Order of attempts:
//   1) main model      (generateContent)
//   2) backup model    (generateContent)  if the main one is busy, slow, rate-limited or down
//   3) the model that said "busy", once more after 1.5s (busy spikes are short)
//   4) main model      (Interactions API) as a last try, if there's time left
// All attempts together never take longer than `deadlineMs`, so the app never
// waits forever. Every attempt is logged (model, endpoint, status, time,
// finish reason) so problems show up in the server logs.

const BASE = (
  process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com"
).replace(/\/$/, "");
const DEFAULT_MODEL = "gemini-3.6-flash";
const DEFAULT_FALLBACK = "gemini-3.5-flash-lite";
const MIN_ATTEMPT_MS = 4000; // don't start an attempt with less time than this
const RETRY_WAIT_MS = 1500; // pause before retrying a model that said "busy"

class AIError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const isEnabled = () => Boolean(process.env.GEMINI_API_KEY);
const model = () => process.env.GEMINI_MODEL || DEFAULT_MODEL;
const fallbackModel = () =>
  process.env.GEMINI_FALLBACK_MODEL || DEFAULT_FALLBACK;
const isGemini3 = (m) => /^gemini-3/.test(m);

// One HTTP call. Never throws for a slow or failed call: returns { status: 0, error }
// so the caller can try the other endpoint.
async function post(label, url, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    const ms = Date.now() - started;
    if (res.ok) {
      const finish = data?.candidates?.[0]?.finishReason;
      console.log(
        `[gemini] ${label} ${res.status} in ${ms}ms${finish ? ` (${finish})` : ""}`,
      );
    } else {
      console.warn(
        `[gemini] ${label} ${res.status} in ${ms}ms: ${data?.error?.message || "no message"}`,
      );
    }
    return { status: res.status, data };
  } catch (err) {
    const ms = Date.now() - started;
    const timedOut = err.name === "AbortError";
    console.warn(
      `[gemini] ${label} ${timedOut ? "timed out" : "failed"} after ${ms}ms${timedOut ? "" : `: ${err.message}`}`,
    );
    return { status: 0, timedOut, data: {} };
  } finally {
    clearTimeout(timer);
  }
}

// Pulls the answer text out of either API's response.
function textFrom(data) {
  if (typeof data.output_text === "string") return data.output_text.trim();
  const pieces = [];
  // Interactions API (v1beta): outputs: [{ type: "text", text }]
  for (const o of data.outputs || [])
    if (o.type === "text" && o.text) pieces.push(o.text);
  // Interactions API (v1): steps: [{ type: "model_output", content: [{ type: "text", text }] }]
  for (const s of data.steps || []) {
    if (s.type !== "model_output") continue;
    for (const c of s.content || [])
      if (c.type === "text" && c.text) pieces.push(c.text);
  }
  // generateContent: candidates[0].content.parts[].text
  for (const p of data.candidates?.[0]?.content?.parts || [])
    if (p.text && !p.thought) pieces.push(p.text);
  return pieces.join("").trim();
}

// A reply that was cut off or blocked is not usable (half a JSON object).
function unusableReason(data) {
  const finish = data?.candidates?.[0]?.finishReason;
  if (finish === "MAX_TOKENS") return "answer was cut off (MAX_TOKENS)";
  if (finish && !["STOP", "FINISH_REASON_UNSPECIFIED"].includes(finish))
    return `answer was blocked (${finish})`;
  if (data?.promptFeedback?.blockReason)
    return `prompt was blocked (${data.promptFeedback.blockReason})`;
  return null;
}

function friendlyError(status, data, timedOut) {
  if (timedOut)
    return new AIError(
      "The AI took too long to answer. Please try again.",
      504,
    );
  if (status === 0)
    return new AIError(
      "Couldn't reach Google Gemini. Check the server's internet connection.",
      502,
    );
  const msg = data?.error?.message || "";
  if (status === 401 || (status === 400 && /api key/i.test(msg)))
    return new AIError(
      "The Gemini API key is not valid. Check GEMINI_API_KEY.",
      500,
    );
  if (status === 403)
    return new AIError(
      "This Gemini API key isn't allowed to use the model. Check the key in Google AI Studio.",
      500,
    );
  if (status === 404)
    return new AIError(
      `Gemini model "${model()}" was not found. Set GEMINI_MODEL to a current Flash model.`,
      500,
    );
  if (status === 429)
    return new AIError(
      "Free AI limit reached for now. Please try again in a minute (or tomorrow).",
      429,
    );
  if (status === 503)
    return new AIError(
      "PaisaFlow AI is very busy right now. Please try again in a minute.",
      503,
    );
  return new AIError(
    msg
      ? `Gemini error: ${msg}`
      : "The AI service had a problem. Please try again.",
    502,
  );
}

// Errors that no other model or endpoint will fix (bad key, no access).
const isFinal = (status, data) =>
  [401, 403].includes(status) ||
  (status === 400 && /api key/i.test(data?.error?.message || ""));

/*
  ask({ system, turns, image, maxTokens, timeoutMs, deadlineMs, json })
    system     – instructions for the model
    turns      – [{ role: "user" | "model", text }]  (last one must be "user")
    image      – optional { data: base64, mimeType } attached to the last user turn
    timeoutMs  – time allowed for EACH attempt
    deadlineMs – time allowed for ALL attempts together (default 45s)
    json       – true = ask Gemini to reply with pure JSON (no ``` fences, no prose)
  Returns the model's reply text.
*/
async function ask({
  system,
  turns,
  image,
  maxTokens = 2048,
  timeoutMs = 20000,
  deadlineMs = 45000,
  json = false,
}) {
  if (!isEnabled())
    throw new AIError(
      "AI is not set up yet. Add GEMINI_API_KEY and restart the server.",
      503,
    );
  const last = turns.length - 1;
  const endAt = Date.now() + deadlineMs;
  const timeLeft = () => endAt - Date.now();
  const attemptMs = () => Math.min(timeoutMs, timeLeft());

  const contents = turns.map((t, i) => ({
    role: t.role === "model" ? "model" : "user",
    parts: [
      ...(i === last && image
        ? [{ inline_data: { mime_type: image.mimeType, data: image.data } }]
        : []),
      { text: t.text },
    ],
  }));
  const generate = (m) =>
    post(
      `${m} generateContent`,
      `${BASE}/v1beta/models/${encodeURIComponent(m)}:generateContent`,
      {
        system_instruction: { parts: [{ text: system }] },
        contents,
        generationConfig: {
          maxOutputTokens: maxTokens,
          ...(json ? { responseMimeType: "application/json" } : {}),
          // Less "thinking" = much faster answers on Gemini 3 models.
          ...(isGemini3(m) ? { thinkingConfig: { thinkingLevel: "low" } } : {}),
        },
      },
      attemptMs(),
    );

  // 1) main model, then 2) backup model
  const models = [...new Set([model(), fallbackModel()])];
  let first = null;
  let busyModel = null; // a model that said "busy" (503/429) quickly: worth one retry
  const tryModel = async (m) => {
    const r = await generate(m);
    if (r.status >= 200 && r.status < 300) {
      const bad = unusableReason(r.data);
      const text = textFrom(r.data);
      if (text && !bad) return { text };
      console.warn(`[gemini] ${m} unusable reply: ${bad || "empty answer"}`);
    }
    if (isFinal(r.status, r.data)) throw friendlyError(r.status, r.data);
    if ([503, 429].includes(r.status) && !busyModel) busyModel = m;
    first = first || r;
    return {};
  };
  for (const m of models) {
    if (timeLeft() < MIN_ATTEMPT_MS) break;
    const { text } = await tryModel(m);
    if (text) return text;
  }

  // Busy spikes on the free tier usually pass within seconds: retry once.
  if (busyModel && timeLeft() >= MIN_ATTEMPT_MS + RETRY_WAIT_MS) {
    await new Promise((r) => setTimeout(r, RETRY_WAIT_MS));
    console.log(`[gemini] retrying ${busyModel} (it was busy)`);
    const { text } = await tryModel(busyModel);
    if (text) return text;
  }

  // 3) Interactions API with the main model (only if there's time left)
  let second = { status: 0, timedOut: true, data: {} };
  if (timeLeft() >= MIN_ATTEMPT_MS) {
    const input = turns.map((t, i) => ({
      type: t.role === "model" ? "model_output" : "user_input",
      content: [
        ...(i === last && image
          ? [{ type: "image", data: image.data, mime_type: image.mimeType }]
          : []),
        { type: "text", text: t.text },
      ],
    }));
    second = await post(
      `${model()} interactions`,
      `${BASE}/v1beta/interactions`,
      {
        model: model(),
        system_instruction: system,
        input,
        generation_config: {
          max_output_tokens: maxTokens,
          thinking_level: "low",
        },
      },
      attemptMs(),
    );
    if (second.status >= 200 && second.status < 300) {
      const text = textFrom(second.data);
      if (text) return text;
      throw new AIError(
        "The AI returned an empty answer. Please try again.",
        502,
      );
    }
  } else {
    console.warn("[gemini] no time left for the Interactions API attempt");
  }

  first = first || { status: 0, timedOut: true, data: {} };
  // Busy / overloaded everywhere: say so in plain words.
  if ([first.status, second.status].some((s) => s === 503))
    throw friendlyError(503);
  if ([first.status, second.status].some((s) => s === 429))
    throw friendlyError(429);
  if (second.status === 0 && first.status !== 0)
    throw friendlyError(first.status, first.data);
  throw friendlyError(
    second.status,
    second.data,
    second.timedOut && first.timedOut,
  );
}

// Finds and parses the first JSON object/array in the model's reply.
function parseJSON(text) {
  const cleaned = String(text || "")
    .replace(/```(?:json)?/gi, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.search(/[[{]/);
    const end = Math.max(cleaned.lastIndexOf("}"), cleaned.lastIndexOf("]"));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    console.warn(
      "[gemini] reply was not valid JSON:",
      cleaned.slice(0, 300).replace(/\s+/g, " "),
    );
    throw new AIError("The AI answer couldn't be read. Please try again.", 502);
  }
}

module.exports = { ask, parseJSON, isEnabled, AIError, model };
