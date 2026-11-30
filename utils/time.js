// Dates in Indian time (IST, UTC+5:30).
// The server runs in UTC, so "today" and "this month" would otherwise be wrong
// for Indian users between midnight and 5:30 AM.

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// "YYYY-MM-DD" for today in India.
function todayIST(now = Date.now()) {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// "YYYY-MM" for the current month in India.
function monthIST(now = Date.now()) {
  return todayIST(now).slice(0, 7);
}

// Use in SQL instead of CURRENT_DATE (which is the database's UTC date).
const SQL_TODAY_IST = "(now() AT TIME ZONE 'Asia/Kolkata')::date";

module.exports = { todayIST, monthIST, SQL_TODAY_IST };
