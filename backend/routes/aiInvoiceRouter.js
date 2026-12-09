import express from "express";
import { GoogleGenAI } from "@google/genai";
import { cleanEnv } from "../config/env.js";

const aiInvoiceRouter = express.Router();

function maskKey(key) {
  if (!key) return "(none)";
  return `${key.slice(0, 6)}...${key.slice(-4)} (${key.length} chars)`;
}

// Build the client from the current .env value (trimmed, quotes removed).
let cachedKey = null;
let ai = null;
function getGeminiClient() {
  const key = cleanEnv("GEMINI_API_KEY");
  if (!key) return { key: "", ai: null };
  if (key !== cachedKey) {
    cachedKey = key;
    ai = new GoogleGenAI({ apiKey: key });
  }
  return { key, ai };
}

{
  const key = cleanEnv("GEMINI_API_KEY");
  if (!key) {
    console.warn("[ai] No GEMINI_API_KEY found in backend/.env");
  } else {
    console.log(`[ai] Using Gemini key ${maskKey(key)}`);
  }
}

// Fallback names, used only if Google's model list can't be read.
// Set GEMINI_MODEL in backend/.env to force a specific model.
const FALLBACK_MODELS = [
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

// Rank a model name: stable flash first, then flash-lite, then pro;
// newer versions before older; previews/experimental last.
function rankModel(name) {
  let score = 0;
  if (/flash/.test(name) && !/lite/.test(name)) score += 300;
  else if (/flash-lite/.test(name)) score += 200;
  else if (/pro/.test(name)) score += 100;
  if (/preview|exp/.test(name)) score -= 150;
  const version = parseFloat((name.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || "0");
  return score + version;
}

let cachedModels = null;
let cachedModelsAt = 0;

// Ask Google which models this API key can actually use for text generation.
async function listUsableModels(ai) {
  if (cachedModels && Date.now() - cachedModelsAt < 10 * 60 * 1000) {
    return cachedModels;
  }
  const names = [];
  const pager = await ai.models.list({ config: { pageSize: 100 } });
  for await (const model of pager) {
    const name = String(model?.name || "").replace(/^models\//, "");
    const actions = model?.supportedActions || [];
    if (!name.startsWith("gemini")) continue;
    if (actions.length && !actions.includes("generateContent")) continue;
    // skip special-purpose models (images, speech, live audio, embeddings...)
    if (/image|tts|audio|live|embed|vision|robotics|computer-use|thinking/.test(name)) continue;
    names.push(name);
  }
  names.sort((a, b) => rankModel(b) - rankModel(a));
  cachedModels = names;
  cachedModelsAt = Date.now();
  console.log(`[ai] Models available to this key: ${names.slice(0, 8).join(", ") || "(none)"}`);
  return names;
}

async function getModelCandidates(ai) {
  const preferred = cleanEnv("GEMINI_MODEL");
  let listed = [];
  try {
    listed = await listUsableModels(ai);
  } catch (err) {
    console.warn("[ai] Could not list Gemini models:", classifyGeminiError(err).message);
  }
  const all = [preferred, ...listed.slice(0, 4), ...FALLBACK_MODELS].filter(Boolean);
  return [...new Set(all)].slice(0, 6);
}

function buildInvoicePrompt(promptText) {
  const invoiceTemplate = {
    invoiceNumber: `INV-${Math.floor(Math.random() * 9000) + 1000}`,
    issueDate: new Date().toISOString().slice(0, 10),
    dueDate: "",
    fromBusinessName: "",
    fromEmail: "",
    fromAddress: "",
    fromPhone: "",
    client: {
      name: "",
      email: "",
      address: "",
      phone: "",
    },
    items: [
      {
        id: "1",
        description: "",
        qty: 1,
        unitPrice: 0,
      },
    ],
    taxPercent: 0,
    notes: "",
  };

  return `
You are an invoice generation assistant.

Task:
- Analyze the user's input text.
- Produce a valid JSON object only.
- Do not return markdown.
- Do not return code fences.
- Do not return explanations.
- The JSON must include all fields from the schema below, even if empty.
- Dates must be in YYYY-MM-DD format.
- qty, unitPrice, and taxPercent must be numbers.

Schema:
${JSON.stringify(invoiceTemplate, null, 2)}

User input:
${promptText}

Return JSON only.
`;
}

function extractTextFromResponse(response) {
  if (!response) return null;

  if (typeof response.text === "string" && response.text.trim()) {
    return response.text.trim();
  }

  if (Array.isArray(response.candidates)) {
    for (const candidate of response.candidates) {
      const parts = candidate?.content?.parts;
      if (Array.isArray(parts)) {
        const joined = parts
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n")
          .trim();

        if (joined) return joined;
      }
    }
  }

  try {
    return JSON.stringify(response);
  } catch {
    return String(response);
  }
}

function classifyGeminiError(err) {
  const raw =
    err?.message ||
    err?.error?.message ||
    err?.response?.data?.error?.message ||
    JSON.stringify(err);

  const text = String(raw);

  if (
    text.includes("API key not valid") ||
    text.includes("API_KEY_INVALID") ||
    text.includes("invalid API key")
  ) {
    return {
      type: "INVALID_KEY",
      message:
        "Google rejected the Gemini API key (API_KEY_INVALID). Create a new key at https://aistudio.google.com/apikey, put it in backend/.env as GEMINI_API_KEY=... (no quotes, no spaces) and restart the backend.",
    };
  }

  if (
    text.includes("reported as leaked") ||
    text.includes("PERMISSION_DENIED")
  ) {
    return {
      type: "LEAKED_KEY",
      message:
        "Your Gemini API key was reported as leaked or is blocked. Create a new API key and replace the old one in .env.",
    };
  }

  if (
    text.includes("RESOURCE_EXHAUSTED") ||
    text.includes("quota") ||
    text.includes("429")
  ) {
    return {
      type: "QUOTA_EXCEEDED",
      message:
        "Gemini quota exceeded for this project/key. Check Google AI Studio quota and billing.",
    };
  }

  if (
    text.includes("NOT_FOUND") ||
    text.includes("not found for API version") ||
    text.includes("is not found")
  ) {
    return {
      type: "MODEL_NOT_FOUND",
      message: "The configured Gemini model name is invalid or unavailable.",
    };
  }


  return {
    type: "UNKNOWN",
    message: text,
  };
}

async function tryGenerateWithModel(ai, modelName, prompt) {
  const response = await ai.models.generateContent({
    model: modelName,
    contents: prompt,
    config: { responseMimeType: "application/json" },
  });

  const text = extractTextFromResponse(response);

  if (!text || !text.trim()) {
    throw new Error(`Empty text returned from model ${modelName}`);
  }

  return { text: text.trim(), modelName };
}

function extractJsonObject(text) {
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");

  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }

  return text.slice(firstBrace, lastBrace + 1);
}

aiInvoiceRouter.post("/generate", async (req, res) => {
  try {
    const { ai } = getGeminiClient();
    if (!ai) {
      return res.status(500).json({
        success: false,
        message:
          "No Gemini API key configured. Add GEMINI_API_KEY=... to backend/.env and restart the backend.",
      });
    }

    const { prompt } = req.body || {};

    if (!prompt || !String(prompt).trim()) {
      return res.status(400).json({
        success: false,
        message: "Prompt text is required.",
      });
    }

    const fullPrompt = buildInvoicePrompt(String(prompt).trim());

    let lastError = null;
    let lastText = null;
    let usedModel = null;
    let fatalError = null;

    const modelCandidates = await getModelCandidates(ai);
    const failures = [];

    for (const modelName of modelCandidates) {
      try {
        const result = await tryGenerateWithModel(ai, modelName, fullPrompt);
        lastText = result.text;
        usedModel = result.modelName;
        break;
      } catch (err) {
        const classified = classifyGeminiError(err);

        console.warn(`Model ${modelName} failed:`, classified.message);
        failures.push(`${modelName}: ${classified.type}`);

        lastError = err;

        // Stop immediately for key problems
        if (
          classified.type === "LEAKED_KEY" ||
          classified.type === "INVALID_KEY"
        ) {
          fatalError = classified;
          break;
        }

        // For quota/model issues, try next model
        continue;
      }
    }

    if (fatalError) {
      return res.status(502).json({
        success: false,
        message: fatalError.message,
        errorType: fatalError.type,
      });
    }

    if (!lastText) {
      const classified = classifyGeminiError(lastError);
      console.warn("[ai] All models failed:", failures.join(" | "));

      return res.status(502).json({
        success: false,
        message: `AI generation failed: ${classified.message} (tried: ${failures.join(", ")})`,
        errorType: classified.type,
        detail: classified.message,
        tried: failures,
      });
    }

    const jsonText = extractJsonObject(lastText);

    if (!jsonText) {
      return res.status(502).json({
        success: false,
        message: "AI returned malformed response: no JSON object found.",
        model: usedModel,
        raw: lastText,
      });
    }

    let data;
    try {
      data = JSON.parse(jsonText);
    } catch (parseErr) {
      console.error("Failed to parse JSON from AI response:", parseErr);

      return res.status(502).json({
        success: false,
        message: "AI returned invalid JSON.",
        model: usedModel,
        raw: lastText,
      });
    }

    // The invoice API rejects items without a description, so make sure
    // every AI item has one and numbers are numbers.
    const rawItems = Array.isArray(data?.items) ? data.items : [];
    data.items = rawItems.map((item, i) => ({
      id: String(item?.id ?? i + 1),
      description:
        typeof item?.description === "string" && item.description.trim()
          ? item.description.trim()
          : `Item ${i + 1}`,
      qty: Number(item?.qty) > 0 ? Number(item.qty) : 1,
      unitPrice: Number(item?.unitPrice) >= 0 ? Number(item.unitPrice) : 0,
    }));
    if (!data.items.length) {
      data.items = [{ id: "1", description: "Service", qty: 1, unitPrice: 0 }];
    }
    data.taxPercent = Number(data.taxPercent) || 0;
    // Let the invoice API assign a unique number (a random AI one can collide → 409).
    delete data.invoiceNumber;

    return res.status(200).json({
      success: true,
      model: usedModel,
      data,
    });
  } catch (err) {
    console.error("AI invoice generation error:", err);

    return res.status(500).json({
      success: false,
      message: "Internal server error during AI invoice generation.",
      detail: err?.message || String(err),
    });
  }
});

export default aiInvoiceRouter;
