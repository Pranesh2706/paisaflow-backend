// Small Google Gemini client (no extra packages: uses Node's built-in fetch).
//
// .env settings:
//   GEMINI_API_KEY=AIza...            (free key from https://aistudio.google.com/apikey)
//   GEMINI_MODEL=gemini-3.6-flash     (optional; any Flash model on the free tier)
//
// It uses the Interactions API (Google's recommended API). If that endpoint
// isn't available it falls back to the older generateContent endpoint, so it
// keeps working while Google moves between API versions.

const BASE = (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
const DEFAULT_MODEL = "gemini-3.6-flash";

class AIError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const isEnabled = () => Boolean(process.env.GEMINI_API_KEY);
const model = () => process.env.GEMINI_MODEL || DEFAULT_MODEL;

async function post(url, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  } catch (err) {
    if (err.name === "AbortError") throw new AIError("The AI took too long to answer. Please try again.", 504);
    throw new AIError("Couldn't reach Google Gemini. Check the server's internet connection.", 502);
  } finally {
    clearTimeout(timer);
  }
}

// Pulls the answer text out of either API's response.
function textFrom(data) {
  if (typeof data.output_text === "string") return data.output_text;
  const pieces = [];
  // Interactions API (v1beta): outputs: [{ type: "text", text }]
  for (const o of data.outputs || []) if (o.type === "text" && o.text) pieces.push(o.text);
  // Interactions API (v1): steps: [{ type: "model_output", content: [{ type: "text", text }] }]
  for (const s of data.steps || []) {
    if (s.type !== "model_output") continue;
    for (const c of s.content || []) if (c.type === "text" && c.text) pieces.push(c.text);
  }
  // generateContent: candidates[0].content.parts[].text
  for (const p of data.candidates?.[0]?.content?.parts || []) if (p.text && !p.thought) pieces.push(p.text);
  return pieces.join("").trim();
}

function friendlyError(status, data) {
  const msg = data?.error?.message || "";
  if (status === 400 && /api key/i.test(msg)) return new AIError("The Gemini API key is not valid. Check GEMINI_API_KEY in backend/.env.", 500);
  if (status === 403) return new AIError("This Gemini API key isn't allowed to use the model. Check the key in Google AI Studio.", 500);
  if (status === 404) return new AIError(`Gemini model "${model()}" was not found. Set GEMINI_MODEL in backend/.env to a current Flash model.`, 500);
  if (status === 429) return new AIError("Free AI limit reached for now. Please try again in a minute (or tomorrow).", 429);
  return new AIError(msg ? `Gemini error: ${msg}` : "The AI service had a problem. Please try again.", 502);
}

/*
  ask({ system, turns, image, maxTokens })
    system – instructions for the model
    turns  – [{ role: "user" | "model", text }]  (last one must be "user")
    image  – optional { data: base64, mimeType } attached to the last user turn
  Returns the model's reply text.
*/
async function ask({ system, turns, image, maxTokens = 1024, timeoutMs = 45000 }) {
  if (!isEnabled()) throw new AIError("AI is not set up yet. Add GEMINI_API_KEY to backend/.env and restart the server.", 503);

  // 1) Interactions API
  const last = turns.length - 1;
  const input = turns.map((t, i) => ({
    type: t.role === "model" ? "model_output" : "user_input",
    content: [
      ...(i === last && image ? [{ type: "image", data: image.data, mime_type: image.mimeType }] : []),
      { type: "text", text: t.text },
    ],
  }));
  let { status, data } = await post(
    `${BASE}/v1beta/interactions`,
    {
      model: model(),
      system_instruction: system,
      input,
      generation_config: { max_output_tokens: maxTokens, thinking_level: "low" },
    },
    timeoutMs
  );
  if (status >= 200 && status < 300) {
    const text = textFrom(data);
    if (text) return text;
  }
  // Errors that a different endpoint won't fix.
  if ([401, 403, 429].includes(status) || (status === 400 && /api key/i.test(data?.error?.message || ""))) {
    throw friendlyError(status, data);
  }

  // 2) Fallback: generateContent
  const contents = turns.map((t, i) => ({
    role: t.role === "model" ? "model" : "user",
    parts: [
      ...(i === last && image ? [{ inline_data: { mime_type: image.mimeType, data: image.data } }] : []),
      { text: t.text },
    ],
  }));
  ({ status, data } = await post(
    `${BASE}/v1beta/models/${encodeURIComponent(model())}:generateContent`,
    {
      system_instruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { maxOutputTokens: maxTokens },
    },
    timeoutMs
  ));
  if (status >= 200 && status < 300) {
    const text = textFrom(data);
    if (text) return text;
    throw new AIError("The AI returned an empty answer. Please try again.", 502);
  }
  throw friendlyError(status, data);
}

// Finds and parses the first JSON object/array in the model's reply.
function parseJSON(text) {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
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
    throw new AIError("The AI answer couldn't be read. Please try again.", 502);
  }
}

module.exports = { ask, parseJSON, isEnabled, AIError, model };
