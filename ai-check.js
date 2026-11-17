// Quick test: is your Gemini API key working?
// Run from the backend folder:  node ai-check.js
require("dotenv").config();
const { ask, isEnabled, model } = require("./finance/gemini");

(async () => {
  if (!isEnabled()) {
    console.log("❌ GEMINI_API_KEY is missing in backend/.env");
    process.exit(1);
  }
  console.log(`Asking ${model()}...`);
  try {
    const reply = await ask({
      system: "You are a friendly assistant. Answer in one short sentence.",
      turns: [{ role: "user", text: "Say hello to PaisaFlow users in Tamil and English." }],
      maxTokens: 100,
    });
    console.log("✅ AI is working! Reply:", reply);
  } catch (err) {
    console.log("❌", err.message);
    process.exit(1);
  }
})();
