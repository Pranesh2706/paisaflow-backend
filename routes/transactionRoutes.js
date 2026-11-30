// LEGACY API (table "transactions"). The web app uses /api/finance instead;
// see server.js. Kept for older app builds.
const express = require("express");
const {
  list,
  getOne,
  create,
  update,
  remove,
  summary,
} = require("../controllers/transactionController");
const { protect } = require("../middleware/authMiddleware");

const router = express.Router();

// Every transaction route needs a logged-in user.
router.use(protect);

// Reject non-numeric ids early (otherwise PostgreSQL throws a 500).
router.param("id", (req, res, next, id) => {
  if (!/^\d+$/.test(id))
    return res.status(404).json({ message: "Transaction not found." });
  next();
});

router.get("/summary", summary); // must come before '/:id'
router.get("/", list);
router.post("/", create);
router.get("/:id", getOne);
router.put("/:id", update);
router.delete("/:id", remove);

module.exports = router;
