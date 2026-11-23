// Bill scanning: the app uploads a photo of a bill and gets back the amount,
// date, shop name, items and a suggested category.
//
// 1) If GEMINI_API_KEY is set, Google Gemini reads the photo (most accurate).
// 2) Otherwise (or if the AI fails) OCR with tesseract.js reads it on your
//    own server: free, no API key. Needs ~500 MB RAM, so it is controlled by
//    ENABLE_OCR=true|false (default: on, except on Render).
//
// Mount in server.js:
//   app.use("/api/scan", require("./routes/scan")());
//
// Needs: npm install multer tesseract.js @tesseract.js-data/eng
//
// Every error reply has a short `code` (AI_TIMEOUT, AI_BUSY, AI_LIMIT, ...)
// so you can see in the app / logs exactly why a scan failed.

const express = require("express");
const multer = require("multer");
const jwt = require("jsonwebtoken");
const path = require("path");
const os = require("os");
const { createWorker } = require("tesseract.js");
const { parseBill } = require("../finance/billParser");
const { ask, parseJSON, isEnabled } = require("../finance/gemini");

let engData;
try {
  engData = require("@tesseract.js-data/eng"); // English language data, bundled (works offline)
} catch {
  engData = null; // falls back to downloading it once from the internet
}

// OCR uses a lot of memory. On small servers (Render free = 512 MB) it can crash
// the whole server, so it's off there unless ENABLE_OCR=true is set.
const OCR_ON = process.env.ENABLE_OCR
  ? process.env.ENABLE_OCR === "true"
  : !process.env.RENDER;

const MAX_MB = 8;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpe?g|png|webp|bmp|heic|heif)$/i.test(file.mimetype))
      cb(null, true);
    else
      cb(
        Object.assign(new Error("Please upload a photo (JPG or PNG)."), {
          status: 400,
        }),
      );
  },
});

function defaultAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: "Please log in." });
  try {
    jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res
      .status(401)
      .json({ message: "Your session has expired. Please log in again." });
  }
}

// One OCR worker is reused for every scan (starting one takes a few seconds).
let workerPromise = null;
let queue = Promise.resolve();
function getWorker() {
  if (!workerPromise) {
    workerPromise = createWorker("eng", 1, {
      ...(engData ? { langPath: engData.langPath, gzip: engData.gzip } : {}),
      cachePath: path.join(os.tmpdir(), "paisaflow-ocr"),
    }).catch((err) => {
      workerPromise = null;
      throw err;
    });
  }
  return workerPromise;
}

// Run scans one at a time so a busy server doesn't run out of memory.
function recognize(buffer) {
  const job = queue.then(async () => {
    const worker = await getWorker();
    const { data } = await worker.recognize(buffer);
    return data.text || "";
  });
  queue = job.catch(() => {});
  return job;
}

const PAYMENT = [
  "UPI",
  "Cash",
  "Debit Card",
  "Credit Card",
  "Net Banking",
  "Wallet",
];
const DEFAULT_CATEGORIES = [
  "Food & Dining",
  "Groceries",
  "Transportation",
  "Shopping",
  "Utilities",
  "Healthcare",
  "Entertainment",
  "Education",
  "Rent",
  "Others",
];
const GEMINI_MIME = /^image\/(png|jpeg|webp|heic|heif)$/i;

// "1,693.00" / "₹1693" / 1693 -> 1693
function toMoney(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = String(v ?? "").replace(/[^0-9.]/g, "");
  return s ? Number(s) : NaN;
}

// Today in India (the server runs in UTC, so an Indian bill from early
// morning would otherwise look like it's "from tomorrow").
function todayIST() {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

// Short reason code for logs / the app, based on the AI error status.
function aiErrorCode(err) {
  if (err.status === 429) return "AI_LIMIT";
  if (err.status === 503) return "AI_BUSY";
  if (err.status === 504) return "AI_TIMEOUT";
  if (err.status === 500) return "AI_CONFIG"; // bad key / model / access
  if (/couldn't be read|empty answer/i.test(err.message)) return "AI_BAD_REPLY";
  return "AI_ERROR";
}

// Sends the photo to Gemini and checks every field it returns.
async function readWithAI(file, categoriesField) {
  let categories = [];
  try {
    categories = JSON.parse(categoriesField || "[]")
      .filter((c) => typeof c === "string")
      .slice(0, 60);
  } catch {
    categories = [];
  }
  const allowed = categories.length ? categories : DEFAULT_CATEGORIES;
  const today = todayIST();

  const reply = await ask({
    system:
      "You read photos of bills and receipts (mostly Indian: restaurants, supermarkets, petrol, pharmacy, electricity, UPI screenshots). " +
      "The photo may be taken at an angle, slightly blurry, or show the bill on a screen; read it anyway. " +
      "Extract the details exactly as printed. The total is the final amount paid (Grand Total / Net Amount / Amount Paid), after tax, discounts and round off. " +
      "Never use Sub Total, tax lines or item counts as the total. " +
      "Indian dates are day-first (12/11/2026 = 12 November 2026). Today is " +
      today +
      ". " +
      'Reply ONLY with JSON: {"isBill":true,"merchant":"shop name","total":123.45,"date":"YYYY-MM-DD or null",' +
      '"category":"one of the allowed categories or null","paymentMethod":"UPI|Cash|Debit Card|Credit Card|Net Banking|Wallet or null",' +
      '"items":[{"name":"item","qty":1,"amount":10.5}]}. Numbers must be plain numbers (no ₹ or commas). Use at most 15 items. ' +
      'If the photo is not a bill or receipt, reply {"isBill":false}.',
    turns: [
      {
        role: "user",
        text: `Allowed categories: ${allowed.join(", ")}`,
      },
    ],
    image: {
      data: file.buffer.toString("base64"),
      mimeType: GEMINI_MIME.test(file.mimetype)
        ? file.mimetype.toLowerCase().replace("image/jpg", "image/jpeg")
        : "image/jpeg",
    },
    json: true, // pure JSON reply, no ``` fences or extra words
    maxTokens: 4096, // room for 15 items (1200 could cut the JSON in half)
    // If the AI is slow we'd rather fall back to OCR than keep the user waiting.
    timeoutMs: Number(process.env.SCAN_AI_TIMEOUT_MS) || 12000, // per attempt
    deadlineMs: Number(process.env.SCAN_AI_DEADLINE_MS) || 25000, // all attempts together
  });

  let d = parseJSON(reply);
  if (Array.isArray(d)) d = d[0] || {};
  if (!d || typeof d !== "object") d = {};
  if (d.isBill === false || d.isBill === "false") return { notABill: true };

  const total = toMoney(d.total);
  const validDate =
    typeof d.date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(d.date) &&
    !Number.isNaN(Date.parse(d.date)) &&
    d.date <= today
      ? d.date
      : null;
  const items = (Array.isArray(d.items) ? d.items : [])
    .filter((i) => i && i.name)
    .slice(0, 15)
    .map((i) => {
      const qty = toMoney(i.qty);
      const amount = toMoney(i.amount);
      return {
        name: String(i.name).trim().slice(0, 60),
        qty: qty > 0 ? qty : 1,
        amount: amount > 0 ? Math.round(amount * 100) / 100 : null,
      };
    });

  const amountOk = total > 0 && total < 1e8;
  return {
    amount: amountOk ? Math.round(total * 100) / 100 : null,
    amountConfidence: amountOk ? "high" : "none",
    date: validDate,
    merchant: d.merchant ? String(d.merchant).trim().slice(0, 60) : null,
    category: allowed.includes(d.category) ? d.category : null,
    paymentMethod: PAYMENT.includes(d.paymentMethod) ? d.paymentMethod : null,
    items,
  };
}

module.exports = function scanRoutes(options = {}) {
  const router = express.Router();
  const auth = options.auth || defaultAuth;

  console.log(
    `[scan] ready: AI ${isEnabled() ? "on" : "off"}, OCR ${OCR_ON ? "on" : "off"}`,
  );

  router.post("/", auth, upload.single("image"), async (req, res) => {
    if (!req.file)
      return res.status(400).json({
        code: "NO_PHOTO",
        message: "No photo received. Please try again.",
      });
    const started = Date.now();
    const kb = Math.round(req.file.size / 1024);
    console.log(`[scan] photo received: ${kb} KB, ${req.file.mimetype}`);

    let aiCode = null;
    if (isEnabled() && req.body?.mode !== "ocr") {
      try {
        const bill = await readWithAI(req.file, req.body?.categories);
        if (bill.notABill) {
          console.log(`[scan] not a bill (${Date.now() - started}ms)`);
          return res.status(422).json({
            code: "NOT_A_BILL",
            message:
              "This doesn't look like a bill or receipt. Try another photo.",
          });
        }
        console.log(
          `[scan] AI ok in ${Date.now() - started}ms: total=${bill.amount} date=${bill.date} merchant=${bill.merchant} items=${bill.items.length}`,
        );
        return res.json({ ...bill, source: "ai", ms: Date.now() - started });
      } catch (err) {
        aiCode = aiErrorCode(err);
        console.warn(
          `[scan] AI failed after ${Date.now() - started}ms [${aiCode}]: ${err.message}`,
        );
        if (!OCR_ON) {
          return res.status(err.status === 429 ? 429 : 503).json({
            code: aiCode,
            message:
              aiCode === "AI_LIMIT"
                ? "Free AI limit reached for now. Please try again in a minute, or enter the bill manually."
                : aiCode === "AI_BUSY"
                  ? "PaisaFlow AI is busy right now. Please try again in a minute, or enter the bill manually."
                  : "Couldn't read this bill right now. Please try again, or enter it manually.",
          });
        }
        console.warn("[scan] Using OCR instead.");
      }
    }

    if (!OCR_ON) {
      return res.status(503).json({
        code: "AI_OFF",
        message:
          "Bill scanning needs PaisaFlow AI. Please enter this bill manually.",
      });
    }

    // OCR fallback. Errors are caught here so the app never waits forever.
    let text;
    try {
      text = await recognize(req.file.buffer);
    } catch (err) {
      console.error("[scan] OCR failed:", err.message);
      return res.status(500).json({
        code: "OCR_FAILED",
        message:
          "Couldn't scan this bill. Please try again or enter it manually.",
      });
    }
    if (!text.trim()) {
      return res.status(422).json({
        code: "NO_TEXT",
        message:
          "Couldn't read any text. Try a clearer, well-lit photo of the bill.",
      });
    }
    const result = parseBill(text);
    console.log(
      `[scan] OCR ok in ${Date.now() - started}ms: total=${result.amount} (${result.amountConfidence})`,
    );
    res.json({
      ...result,
      items: [],
      source: "ocr",
      aiCode, // why AI wasn't used (null if AI is off)
      ms: Date.now() - started,
    });
  });

  // Warm up the OCR scanner in the background (only needed when AI is off).
  if (OCR_ON && options.warmUp !== false && !isEnabled())
    setTimeout(() => getWorker().catch(() => {}), 2000);

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err.code === "LIMIT_FILE_SIZE")
      return res.status(413).json({
        code: "TOO_LARGE",
        message: `Photo is too large (max ${MAX_MB} MB).`,
      });
    if (err.status === 400)
      return res.status(400).json({ code: "BAD_PHOTO", message: err.message });
    console.error("[scan] Bill scan error:", err);
    res.status(500).json({
      code: "SCAN_ERROR",
      message:
        "Couldn't scan this bill. Please try again or enter it manually.",
    });
  });

  return router;
};
