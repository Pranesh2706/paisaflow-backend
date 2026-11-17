// Bill scanning: the app uploads a photo of a bill and gets back the amount,
// date, shop name, items and a suggested category.
//
// 1) If GEMINI_API_KEY is set, Google Gemini reads the photo (most accurate).
// 2) Otherwise (or if the AI fails) OCR with tesseract.js reads it on your
//    own server: free, no API key.
//
// Mount in server.js:
//   app.use("/api/scan", require("./routes/scan")());
//
// Needs: npm install multer tesseract.js @tesseract.js-data/eng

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

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 MB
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
  const today = new Date().toISOString().slice(0, 10);
  const reply = await ask({
    system:
      "You read photos of bills and receipts (mostly Indian: restaurants, supermarkets, petrol, pharmacy, electricity, UPI screenshots). " +
      "Extract the details exactly as printed. The total is the final amount paid (Grand Total / Net Amount / Amount Paid), after tax and discounts. " +
      "Indian dates are day-first (12/11/2026 = 12 November 2026). Today is " +
      today +
      ". " +
      'Reply ONLY with JSON: {"isBill":true,"merchant":"shop name","total":123.45,"date":"YYYY-MM-DD or null",' +
      '"category":"one of the allowed categories or null","paymentMethod":"UPI|Cash|Debit Card|Credit Card|Net Banking|Wallet or null",' +
      '"items":[{"name":"item","qty":1,"amount":10.5}]}. Use at most 15 items. If the photo is not a bill or receipt, reply {"isBill":false}.',
    turns: [
      {
        role: "user",
        text: `Allowed categories: ${categories.length ? categories.join(", ") : "Food & Dining, Groceries, Transportation, Shopping, Utilities, Healthcare, Entertainment, Education, Rent, Others"}`,
      },
    ],
    image: {
      data: file.buffer.toString("base64"),
      mimeType: /png/i.test(file.mimetype) ? "image/png" : "image/jpeg",
    },
    maxTokens: 1200,
    timeoutMs: 25000,
  });
  const d = parseJSON(reply);
  if (d.isBill === false) return { notABill: true };

  const total = Number(String(d.total ?? "").replace(/[^0-9.]/g, ""));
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
    .map((i) => ({
      name: String(i.name).slice(0, 60),
      qty: Number(i.qty) > 0 ? Number(i.qty) : 1,
      amount:
        Number(i.amount) > 0 ? Math.round(Number(i.amount) * 100) / 100 : null,
    }));
  return {
    amount: total > 0 && total < 1e8 ? Math.round(total * 100) / 100 : null,
    amountConfidence: total > 0 ? "high" : "none",
    date: validDate,
    merchant: d.merchant ? String(d.merchant).trim().slice(0, 60) : null,
    category: categories.includes(d.category) ? d.category : null,
    paymentMethod: PAYMENT.includes(d.paymentMethod) ? d.paymentMethod : null,
    items,
  };
}

module.exports = function scanRoutes(options = {}) {
  const router = express.Router();
  const auth = options.auth || defaultAuth;

  router.post("/", auth, upload.single("image"), async (req, res) => {
    if (!req.file)
      return res
        .status(400)
        .json({ message: "No photo received. Please try again." });
    const started = Date.now();

    if (isEnabled() && req.body?.mode !== "ocr") {
      try {
        const bill = await readWithAI(req.file, req.body?.categories);
        if (bill.notABill) {
          return res
            .status(422)
            .json({
              message:
                "This doesn't look like a bill or receipt. Try another photo.",
            });
        }
        return res.json({ ...bill, source: "ai", ms: Date.now() - started });
      } catch (err) {
        console.warn("AI bill reading failed:", err.message);
        if (!OCR_ON) {
          return res.status(err.status === 429 ? 429 : 503).json({
            message:
              err.status === 429
                ? "Free AI limit reached for now. Please try again in a minute, or enter the bill manually."
                : "Couldn't read this bill right now. Please try again, or enter it manually.",
          });
        }
        console.warn("Using OCR instead.");
      }
    }

    if (!OCR_ON) {
      return res
        .status(503)
        .json({
          message:
            "Bill scanning needs PaisaFlow AI. Please enter this bill manually.",
        });
    }

    // OCR fallback. Errors are caught here so the app never waits forever.
    let text;
    try {
      text = await recognize(req.file.buffer);
    } catch (err) {
      console.error("OCR failed:", err.message);
      return res
        .status(500)
        .json({
          message:
            "Couldn't scan this bill. Please try again or enter it manually.",
        });
    }
    if (!text.trim()) {
      return res
        .status(422)
        .json({
          message:
            "Couldn't read any text. Try a clearer, well-lit photo of the bill.",
        });
    }
    const result = parseBill(text);
    res.json({ ...result, items: [], source: "ocr", ms: Date.now() - started });
  });

  // Warm up the OCR scanner in the background (only needed when AI is off).
  if (OCR_ON && options.warmUp !== false && !isEnabled())
    setTimeout(() => getWorker().catch(() => {}), 2000);

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err.code === "LIMIT_FILE_SIZE")
      return res
        .status(413)
        .json({ message: "Photo is too large (max 8 MB)." });
    if (err.status === 400)
      return res.status(400).json({ message: err.message });
    console.error("Bill scan error:", err);
    res
      .status(500)
      .json({
        message:
          "Couldn't scan this bill. Please try again or enter it manually.",
      });
  });

  return router;
};
