// Reads the text of a scanned bill (from OCR) and picks out the
// total amount, the bill date, the shop name and a likely category.
// Written for Indian bills: ₹ / Rs / INR, DD/MM/YYYY dates, GST lines.

const MONTHS = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

// Lines that hold the final amount, best first.
const TOTAL_PATTERNS = [
  /grand\s*total/i,
  /net\s*(amount|payable|total|amt)/i,
  /(amount|amt)\s*(payable|paid|due)/i,
  /total\s*(amount|amt|payable|due|rs|inr|₹)/i,
  /bill\s*(amount|amt|total)/i,
  /to\s*pay/i,
  /^\s*total\b/i,
  /^\s*(amount|amt)\b\s*[:=(]?\s*(rs|inr|₹)?/i,
  /\btotal\b/i,
];

// Lines that look like totals but are not the bill total.
const NOT_TOTAL =
  /sub\s*-?\s*total|total\s*(qty|quantity|items?|savings?|discount|tax|gst|cgst|sgst|weight|mrp)|round\s*off|tendered|change|cash\s*paid|you\s*saved|taxable/i;

const SKIP_AS_MERCHANT =
  /tax\s*invoice|invoice|receipt|bill\s*(no|of)|cash\s*memo|gstin|gst\s*no|fssai|phone|ph\b|mob|tel|date|time|www\.|@|^\W*$|^\d|thank|welcome|customer|copy|order|table|cashier|counter/i;

const CATEGORY_KEYWORDS = [
  [
    "Food & Dining",
    /swiggy|zomato|restaurant|hotel|cafe|caf[eé]|bakery|biryani|kitchen|dhaba|food|pizza|burger|kfc|mcdonald|domino|starbucks|chai|tea|juice|sweets|mess|canteen|bhavan|udupi/i,
  ],
  [
    "Groceries",
    /mart|daily\s*needs|stores|departmental|atta|\bdal\b|\brice\b|sugar|\boil\b|provisions?|supermarket|super\s*market|grocery|groceries|dmart|d-mart|reliance\s*(fresh|smart)|more\s*retail|big\s*bazaar|bigbasket|blinkit|zepto|instamart|provision|kirana|vegetable|fruits|dairy|milk|nilgiris|spencer/i,
  ],
  [
    "Transportation",
    /petrol|fuel|diesel|indian\s*oil|iocl|bharat\s*petroleum|bpcl|hindustan\s*petroleum|hpcl|\bshell\b|uber|ola|rapido|metro|parking|toll|fastag|auto|taxi|irctc|redbus/i,
  ],
  [
    "Healthcare",
    /pharma|pharmacy|medical|medicals|chemist|apollo|medplus|hospital|clinic|diagnostic|lab|netmeds|1mg|doctor|dental/i,
  ],
  [
    "Utilities",
    /electricity|eb\s*bill|tneb|tangedco|bescom|mseb|water\s*bill|gas|indane|bharat\s*gas|hp\s*gas|airtel|jio|vodafone|\bvi\b|bsnl|broadband|recharge|dth|tata\s*play/i,
  ],
  [
    "Shopping",
    /amazon|flipkart|myntra|ajio|meesho|nykaa|mall|fashion|textile|silks|garments|footwear|lifestyle|westside|pantaloons|trends|max\s*fashion|decathlon|croma|reliance\s*digital|electronics|mobiles/i,
  ],
  [
    "Entertainment",
    /pvr|inox|cinema|theatre|theater|movie|bookmyshow|netflix|spotify|hotstar|prime\s*video|gaming|bowling/i,
  ],
  [
    "Education",
    /school|college|tuition|academy|institute|books|book\s*store|stationery|xerox|udemy|coursera/i,
  ],
  ["Rent", /\brent\b|lease|pg\s*accommodation|hostel/i],
];

// "1,23,456.78" / "1,234.50" / "Rs.450" -> numbers
function numbersIn(line) {
  const out = [];
  const re =
    /(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/gi;
  let m;
  while ((m = re.exec(line))) {
    const raw = m[1];
    const n = Number(raw.replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    out.push({ value: n, hasDecimals: /\.\d{1,2}$/.test(raw), raw });
  }
  return out;
}

// Common OCR slips on numbers: O->0, l/I->1, S->5 inside digit groups.
function cleanLine(line) {
  return line
    .replace(/(?<=\d)[oO](?=\d|\b)/g, "0")
    .replace(/(?<=\d)[lI|](?=\d)/g, "1")
    .replace(/(?<=\d)\s+\.(?=\d)/g, ".")
    .replace(/(?<=\d)\.\s+(?=\d{2}\b)/g, ".")
    .replace(/(?<=\d),(?=\d{2}\b)(?!\d{3})/g, ".") // "450,00" -> "450.00"
    .replace(/[“”]/g, '"');
}

const looksLikeIdNumber = (n) =>
  n.value >= 1e7 || (!n.hasDecimals && n.raw.replace(/,/g, "").length >= 7);

function findAmount(lines) {
  for (const pattern of TOTAL_PATTERNS) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!pattern.test(line) || NOT_TOTAL.test(line)) continue;
      let nums = numbersIn(line).filter(
        (n) => !looksLikeIdNumber(n) && n.value > 0,
      );
      // Amount is sometimes on the next line ("Grand Total\n 1,250.00")
      if (!nums.length && lines[i + 1])
        nums = numbersIn(lines[i + 1]).filter(
          (n) => !looksLikeIdNumber(n) && n.value > 0,
        );
      if (nums.length) {
        const pick =
          nums.filter((n) => n.hasDecimals).pop() || nums[nums.length - 1];
        return {
          value: pick.value,
          confidence:
            pattern === TOTAL_PATTERNS[TOTAL_PATTERNS.length - 1]
              ? "medium"
              : "high",
        };
      }
    }
  }
  // No "total" line found: use the biggest money-looking number on the bill.
  const all = lines
    .filter(
      (l) =>
        !/gst|phone|mob|tel|fssai|bill\s*no|invoice\s*no|date|time/i.test(l),
    )
    .flatMap(numbersIn)
    .filter((n) => n.hasDecimals && n.value > 0 && !looksLikeIdNumber(n));
  if (all.length)
    return { value: Math.max(...all.map((n) => n.value)), confidence: "low" };
  return null;
}

const pad = (n) => String(n).padStart(2, "0");
function validDate(y, m, d) {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  const now = new Date();
  // Bills are from the past (allow 2 days ahead for timezone slips) and not ancient.
  if (dt > new Date(now.getTime() + 2 * 86400000) || y < now.getFullYear() - 5)
    return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function findDate(text) {
  const patterns = [
    // 2026-11-14
    [
      /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/,
      (m) => validDate(+m[1], +m[2], +m[3]),
    ],
    // 14/11/2026, 14-11-26, 14.11.2026 (Indian day-first)
    [
      /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/,
      (m) => validDate(+m[3], +m[2], +m[1]) || validDate(+m[3], +m[1], +m[2]),
    ],
    // 14 Nov 2026, 14-Nov-26, 14 November, 2026
    [
      /\b(\d{1,2})[\s-]*([A-Za-z]{3,9})[\s,-]*(\d{2,4})\b/,
      (m) =>
        MONTHS[m[2].slice(0, 4).toLowerCase()] ||
        MONTHS[m[2].slice(0, 3).toLowerCase()]
          ? validDate(
              +m[3],
              MONTHS[m[2].slice(0, 4).toLowerCase()] ||
                MONTHS[m[2].slice(0, 3).toLowerCase()],
              +m[1],
            )
          : null,
    ],
    // Nov 14, 2026
    [
      /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/,
      (m) =>
        MONTHS[m[1].slice(0, 3).toLowerCase()]
          ? validDate(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2])
          : null,
    ],
  ];
  // Prefer a line that says "date".
  const lines = text.split("\n");
  const ordered = [
    ...lines.filter((l) => /date|dt\b|dated/i.test(l)),
    ...lines,
  ];
  for (const line of ordered) {
    for (const [re, toDate] of patterns) {
      const m = line.match(re);
      const d = m && toDate(m);
      if (d) return d;
    }
  }
  return null;
}

function findMerchant(lines) {
  for (const raw of lines.slice(0, 8)) {
    const line = raw
      .replace(/[^A-Za-z0-9&'.\- ]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const letters = (line.match(/[A-Za-z]/g) || []).length;
    if (letters < 3 || letters < line.length * 0.5) continue;
    if (SKIP_AS_MERCHANT.test(line)) continue;
    return line
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase())
      .slice(0, 60);
  }
  return null;
}

// Scores every category instead of taking the first match, so one word
// ("Tata Tea" on a grocery bill) can't decide it. The shop name (first lines)
// counts 3x because it says the most about what kind of place this is.
function guessCategory(text, merchant = "") {
  const head = [merchant, ...text.split("\n").slice(0, 4)].join(" ");
  let best = null;
  let bestScore = 0;
  for (const [category, re] of CATEGORY_KEYWORDS) {
    const all = new RegExp(re.source, "gi");
    const score =
      (text.match(all) || []).length + 3 * (head.match(all) || []).length;
    if (score > bestScore) {
      best = category;
      bestScore = score;
    }
  }
  return best;
}

function guessPaymentMethod(text) {
  if (/\bupi\b|gpay|google\s*pay|phonepe|paytm|bhim/i.test(text)) return "UPI";
  if (/credit\s*card/i.test(text)) return "Credit Card";
  if (/debit\s*card|\bcard\b|visa|mastercard|rupay/i.test(text))
    return "Debit Card";
  if (/\bcash\b/i.test(text)) return "Cash";
  return null;
}

function parseBill(rawText = "") {
  const text = rawText.replace(/\r/g, "");
  const lines = text
    .split("\n")
    .map((l) => cleanLine(l).trim())
    .filter(Boolean);
  const amount = findAmount(lines);
  const merchant = findMerchant(lines);
  return {
    amount: amount?.value ?? null,
    amountConfidence: amount?.confidence ?? "none",
    date: findDate(lines.join("\n")),
    merchant,
    category: guessCategory(text, merchant || ""),
    paymentMethod: guessPaymentMethod(text),
    text: lines.join("\n").slice(0, 3000),
  };
}

module.exports = { parseBill };
