/**
 * The chain of language models behind the assistant.
 *
 * The platform answers what it can from its own engines and knowledge base
 * first — see localAnswer.ts — and only what survives that reaches a model. But
 * what did reach one used to reach exactly one, and a free tier is not a
 * dependable thing to hang a feature on: quotas exhaust mid-afternoon, free
 * models get retired without notice, and a provider having a bad hour looked
 * identical to the assistant being broken.
 *
 * So the model call is a chain rather than a call. Each engine is tried in
 * order and the first that answers wins; an engine that is unconfigured is
 * skipped, and one that fails, times out, or is rate-limited hands on to the
 * next instead of ending the request. Running out of engines entirely is still
 * survivable — the caller degrades to the nearest knowledge entries.
 *
 * Order is deliberate: Claude first when its key is set (the owner's choice,
 * 21 October — it reads photos and answers Arabic well, and it is paid, so it
 * is not subject to a free tier's afternoon), then Gemini, against which the
 * knowledge base and the prompt were tuned, then the OpenRouter free pool as
 * the standby.
 */

import Anthropic from "@anthropic-ai/sdk";

export interface EngineAttempt {
  engine: string;
  reason: string;
}

export interface EngineResult {
  text: string;
  /** Which engine produced it, for the response body and the logs. */
  engine: string;
  /** Engines tried and rejected before this one answered. */
  attempts: EngineAttempt[];
}

/** A photo the visitor attached: its MIME type and the bytes, base64. */
export interface EngineImage {
  mime: string;
  data: string;
}

/**
 * OpenAPI-subset JSON Schema understood natively by Gemini `responseSchema`
 * and included in the structured prompt for fallback engines.
 */
export interface JsonSchema {
  type: "OBJECT" | "ARRAY" | "STRING" | "NUMBER" | "INTEGER" | "BOOLEAN";
  description?: string;
  enum?: readonly string[];
  nullable?: boolean;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
}

export interface Engine {
  name: string;
  generate(system: string, user: string): Promise<string>;
  /**
   * The same call with a photo in front of the text. Only an engine whose
   * model reads images implements it; the chain skips the others when a photo
   * is attached rather than sending a text-only model a question about a
   * picture it cannot see.
   */
  generateWithImage?(system: string, user: string, image: EngineImage): Promise<string>;
  /**
   * Structured JSON generation adhering to `schema`, optionally with an image.
   * Gemini enforces the schema natively via `responseMimeType` + `responseSchema`;
   * other engines enforce it via prompt + strict validation in `generateStructuredWithFallback`.
   */
  generateJson?(
    system: string,
    user: string,
    schema: JsonSchema,
    image?: EngineImage,
  ): Promise<string>;
}

class EngineFailure extends Error {}

/**
 * Per-engine ceiling. A visitor is waiting, and the whole point of a chain is
 * that a slow provider costs a few seconds rather than the answer — so an engine
 * that has not replied by now is treated as one that will not.
 */
const ENGINE_TIMEOUT_MS = 25000;

/* ------------------------------------------------------------------ *
 * Claude (Anthropic)
 * ------------------------------------------------------------------ */

interface AnthropicOptions {
  maxTokens?: number;
}

/**
 * The owner's Claude key (البند ١١٩، 21 أكتوبر: «هناك مفتاح كلاود جرّبه…
 * استفد منه في الشكاوى»). One engine serves the assistant, the photo
 * reading and the complaints auto-reply alike, because all three build the
 * same chain.
 *
 * Effort is low on purpose: a visitor is waiting behind ENGINE_TIMEOUT_MS,
 * and these are short answers about a crop or a complaint, not proofs. The
 * server-side fallback is on, so a request the model's own safeguards decline
 * is re-run on a sibling model inside the same call rather than failing here.
 * No retries: the chain itself is the retry.
 */
function anthropicEngine(
  apiKey: string,
  model = "claude-opus-5-5",
  opts: AnthropicOptions = {},
): Engine {
  const maxTokens = opts.maxTokens ?? 8000;
  const client = new Anthropic({ apiKey, timeout: ENGINE_TIMEOUT_MS, maxRetries: 0 });
  const call = async (system: string, content: Anthropic.Beta.BetaContentBlockParam[]): Promise<string> => {
    let res: Anthropic.Beta.BetaMessage;
    try {
      res = await client.beta.messages.create({
        model,
        // Thinking is always on for this model and counts against the cap, so
        // the cap leaves room for it and for the answer.
        max_tokens: maxTokens,
        output_config: { effort: "low" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system,
        messages: [{ role: "user", content }],
      });
    } catch (err) {
      if (err instanceof Anthropic.APIError) {
        throw new EngineFailure(`HTTP ${err.status}: ${err.message.slice(0, 200)}`);
      }
      throw err;
    }

    if (res.stop_reason === "refusal") {
      throw new EngineFailure(`refused${res.stop_details?.category ? ` (${res.stop_details.category})` : ""}`);
    }
    const text = res.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
    if (!text) throw new EngineFailure(`empty response (${res.stop_reason})`);
    return text;
  };
  const buildContent = (user: string, image?: EngineImage): Anthropic.Beta.BetaContentBlockParam[] =>
    image
      ? [
          {
            type: "image",
            // The route admits only JPEG, PNG and WebP (assistantPhoto.ts), all of which the API accepts.
            source: {
              type: "base64",
              media_type: image.mime as "image/jpeg" | "image/png" | "image/webp",
              data: image.data,
            },
          },
          { type: "text", text: user },
        ]
      : [{ type: "text", text: user }];
  return {
    name: `anthropic/${model}`,
    generate: (system, user) => call(system, [{ type: "text", text: user }]),
    // The photo first, then the question, as the API's own examples order them.
    generateWithImage: (system, user, image) => call(system, buildContent(user, image)),
    generateJson: (system, user, schema, image) =>
      call(
        `${system}\n\nRespond ONLY with a single valid JSON object matching this schema (no markdown fences, no commentary):\n${JSON.stringify(schema)}`,
        buildContent(user, image),
      ),
  };
}

/* ------------------------------------------------------------------ *
 * Gemini
 * ------------------------------------------------------------------ */

type GeminiThinkingLevel = "minimal" | "low" | "medium" | "high";

interface GeminiOptions {
  maxOutputTokens?: number;
  thinkingLevel?: GeminiThinkingLevel;
}

function geminiEngine(
  apiKey: string,
  model = "gemini-flash-latest",
  opts: GeminiOptions = {},
): Engine {
  const maxOutputTokens = opts.maxOutputTokens ?? 3072;
  type GeminiPart = { text: string } | { inline_data: { mime_type: string; data: string } };
  const call = async (
    system: string,
    parts: GeminiPart[],
    schema?: JsonSchema,
  ): Promise<string> => {
      const generationConfig: Record<string, unknown> = {
        maxOutputTokens,
        temperature: schema ? 0.2 : 0.3,
      };
      if (opts.thinkingLevel) {
        generationConfig.thinkingConfig = { thinkingLevel: opts.thinkingLevel };
      }
      if (schema) {
        generationConfig.responseMimeType = "application/json";
        generationConfig.responseSchema = schema;
      }

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            // Header rather than ?key=. A secret in a URL is copied into proxy
            // logs, APM traces, and any error that echoes the request URL —
            // including, once, a diagnostics report meant to be safe to paste.
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts }],
            generationConfig,
          }),
          signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
        },
      );

      if (!res.ok) {
        throw new EngineFailure(
          `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
        );
      }

      const data = await res.json();

      /*
       * Join every part rather than reading the first. The model may split an
       * answer across parts, and it can emit a reasoning part before the reply —
       * taking parts[0] blindly returns a thought or nothing at all. Parts
       * flagged as thoughts are dropped; they are not for the reader.
       */
      type Part = { text?: string; thought?: boolean };
      const answerParts: Part[] = data.candidates?.[0]?.content?.parts ?? [];
      const text = answerParts
        .filter((p) => !p.thought && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
        .trim();

      if (!text) throw new EngineFailure("empty response");
      return text;
  };
  return {
    name: `gemini/${model}`,
    generate: (system, user) => call(system, [{ text: user }]),
    // The photo goes first, as Google's own examples order it; the question follows.
    generateWithImage: (system, user, image) =>
      call(system, [{ inline_data: { mime_type: image.mime, data: image.data } }, { text: user }]),
    generateJson: (system, user, schema, image) =>
      call(
        system,
        image
          ? [{ inline_data: { mime_type: image.mime, data: image.data } }, { text: user }]
          : [{ text: user }],
        schema,
      ),
  };
}

/* ------------------------------------------------------------------ *
 * OpenRouter
 * ------------------------------------------------------------------ */

/**
 * One entry, and it is a router rather than a model: OpenRouter picks from
 * whatever is actually free at request time.
 *
 * Naming free models was tried twice and failed twice in production. First the
 * named models were retired — 404, "this model is unavailable for free" — which
 * took the whole standby chain out while the key and the wiring were fine. Then
 * the router was added with the named models kept behind it as a hedge, and
 * that failed too, for a reason worth writing down:
 *
 *   OpenRouter validates every id in the `models` array before it routes
 *   anywhere. One bad id answers 400 for the entire request. A fallback list is
 *   therefore only as reliable as its *worst* entry — the opposite of what a
 *   fallback is for.
 *
 * So the hedge was the bug. The router alone already does inside one request
 * what the list was trying to do across several, and it cannot go stale.
 * OPENROUTER_MODELS still overrides this without touching code; the live pool
 * is at https://openrouter.ai/models?max_price=0.
 */
const DEFAULT_OPENROUTER_MODELS = ["openrouter/free"]

/**
 * OpenRouter rejects a routing list longer than this — "'models' array must
 * have 3 items or fewer", HTTP 400, which fails the whole request rather than
 * routing to the first three. Sending five in one call silently disabled the
 * entire standby pool.
 *
 * The pool is not truncated to fit. It is split across several engines of three,
 * so the chain still reaches every model: server-side routing inside each
 * request, and this module's own fallback between them.
 */
const OPENROUTER_MODELS_PER_REQUEST = 3;

function openRouterEngine(apiKey: string, models: string[]): Engine {
  return {
    name: `openrouter/${models[0]}`,
    async generate(system, user) {
      const res = await fetch(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            // Optional attribution headers OpenRouter uses for its rankings.
            // The address is the platform's own; sudagri.vercel.app was never
            // ours, so the attribution pointed at a stranger.
            "HTTP-Referer": "https://zadam-khaki.vercel.app",
            "X-Title": "SudAgri",
          },
          body: JSON.stringify({
            // OpenRouter routes down this list itself, so one request covers
            // several models: one that is unavailable, retired or rate limited
            // is passed over server-side without another round trip. The list
            // is capped at three by the API — see OPENROUTER_MODELS_PER_REQUEST.
            model: models[0],
            models: models.slice(1, OPENROUTER_MODELS_PER_REQUEST),
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            max_tokens: 3072,
            temperature: 0.3,
          }),
          signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
        },
      );

      if (!res.ok) {
        throw new EngineFailure(
          `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
        );
      }

      const data = await res.json();
      const text: string = (data?.choices?.[0]?.message?.content ?? "").trim();

      if (!text) throw new EngineFailure("empty response");
      return text;
    },
  };
}

/* ------------------------------------------------------------------ *
 * Assembling and running the chain
 * ------------------------------------------------------------------ */

export type EngineTask = "default" | "fast" | "complex" | "photo" | "structured";

export const DEFAULT_GEMINI_FAST_MODEL = "gemini-helium";
export const DEFAULT_GEMINI_PINNED_FLASH = "gemini-3.8-flash";
export const DEFAULT_GEMINI_STRONG_MODEL = "gemini-4-neon";
export const DEFAULT_ANTHROPIC_FAST_MODEL = "claude-sonnet-5-5";
export const DEFAULT_ANTHROPIC_STRONG_MODEL = "claude-opus-5-5";

export interface EngineEnv {
  anthropicKey?: string;
  geminiKey?: string;
  openRouterKey?: string;
  /** Comma-separated override for the free pool. */
  openRouterModels?: string;
  /** Optional model overrides so deployments can adjust models without a code change. */
  geminiFastModel?: string;
  geminiStrongModel?: string;
  anthropicFastModel?: string;
  anthropicStrongModel?: string;
}

/** Reads engine keys and optional model overrides from process.env in one place. */
export function engineEnvFromProcess(
  env: Record<string, string | undefined> = process.env,
): EngineEnv {
  return {
    anthropicKey: env.ANTHROPIC_API_KEY,
    geminiKey: env.GEMINI_API_KEY,
    openRouterKey: env.OPENROUTER_API_KEY,
    openRouterModels: env.OPENROUTER_MODELS,
    geminiFastModel: env.GEMINI_FAST_MODEL,
    geminiStrongModel: env.GEMINI_STRONG_MODEL,
    anthropicFastModel: env.ANTHROPIC_FAST_MODEL,
    anthropicStrongModel: env.ANTHROPIC_STRONG_MODEL,
  };
}

const cleanModelId = (value: string | undefined, fallback: string): string => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
};

const COMPLEX_QUESTION_RE =
  /جدوى|مقارنة|قارن|خطة\s+موسم|دراسة\s+اقتصادية|ميزانية|تمويل|شروط\s+التصدير|تحليل\s+تربة|برنامج\s+تسميد|أعراض\s+متعددة|خسائر|تخطيط|feasibility|compare|comparison|season\s+plan|export\s+requirements|budget|multi-step/i;

/**
 * Routes everyday text questions to the fast, lower-cost Gemini tier while
 * reserving frontier reasoning models for long, multi-part, or planning/comparison
 * prompts. Pure and synchronous — zero latency and zero extra API calls.
 */
export function classifyAssistantTask(question: string): "fast" | "complex" {
  const trimmed = question.trim();
  if (trimmed.length > 220) return "complex";
  const questionMarks = (trimmed.match(/[؟?]/g) ?? []).length;
  if (questionMarks >= 2) return "complex";
  if (COMPLEX_QUESTION_RE.test(trimmed)) return "complex";
  return "fast";
}

function appendOpenRouterEngines(engines: Engine[], env: EngineEnv): void {
  if (!env.openRouterKey) return;
  const configured = (env.openRouterModels ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  const pool = configured.length > 0 ? configured : DEFAULT_OPENROUTER_MODELS;

  // Split rather than truncate: OpenRouter caps one request's routing list at
  // three, so a pool of five becomes two engines the chain falls through
  // instead of two models nobody can reach.
  for (let i = 0; i < pool.length; i += OPENROUTER_MODELS_PER_REQUEST) {
    engines.push(
      openRouterEngine(
        env.openRouterKey,
        pool.slice(i, i + OPENROUTER_MODELS_PER_REQUEST),
      ),
    );
  }
}

function pushUniqueEngine(engines: Engine[], seen: Set<string>, engine: Engine): void {
  if (seen.has(engine.name)) return;
  seen.add(engine.name);
  engines.push(engine);
}

/**
 * Builds the chain from whatever is configured. An absent key is not an error:
 * it means that engine is simply not part of the chain, so the platform runs on
 * one provider, or five, or none, without a code change.
 *
 * When `task` is supplied (البند ٢١٠):
 * - `"fast"`: Gemini fast tier (`gemini-helium` → `gemini-3.8-flash`) with low
 *   thinking budget leads, followed by Claude fast (`claude-sonnet-5-5`, 2048
 *   tokens) and OpenRouter. Cuts cost and latency on everyday Q&A, translations
 *   and support replies.
 * - `"complex"`: Frontier reasoning (`gemini-4-neon` → `claude-opus-5-5`) leads,
 *   then falls back through the fast tier and OpenRouter.
 * - `"photo"`: Vision-capable models (`gemini-4-neon` → `claude-opus-5-5` →
 *   `gemini-helium` → `gemini-3.8-flash`).
 * - `"structured"`: Native Gemini JSON Schema models (`gemini-helium` →
 *   `gemini-3.8-flash`) lead for receipt extraction and structured outputs, with
 *   Claude JSON fallbacks behind them.
 * - `"default"`: Preserves the original flat chain for legacy callers.
 */
export function buildEngines(env: EngineEnv, task: EngineTask = "default"): Engine[] {
  const engines: Engine[] = [];
  const seen = new Set<string>();

  const geminiFast = cleanModelId(env.geminiFastModel, DEFAULT_GEMINI_FAST_MODEL);
  const geminiStrong = cleanModelId(env.geminiStrongModel, DEFAULT_GEMINI_STRONG_MODEL);
  const anthropicFast = cleanModelId(env.anthropicFastModel, DEFAULT_ANTHROPIC_FAST_MODEL);
  const anthropicStrong = cleanModelId(env.anthropicStrongModel, DEFAULT_ANTHROPIC_STRONG_MODEL);

  if (task === "fast") {
    if (env.geminiKey) {
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, geminiFast, { maxOutputTokens: 2048, thinkingLevel: "low" }));
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, DEFAULT_GEMINI_PINNED_FLASH, { maxOutputTokens: 2048, thinkingLevel: "low" }));
    }
    if (env.anthropicKey) {
      pushUniqueEngine(engines, seen, anthropicEngine(env.anthropicKey, anthropicFast, { maxTokens: 2048 }));
    }
    appendOpenRouterEngines(engines, env);
    return engines;
  }

  if (task === "complex") {
    if (env.geminiKey) {
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, geminiStrong, { maxOutputTokens: 3072, thinkingLevel: "medium" }));
    }
    if (env.anthropicKey) {
      pushUniqueEngine(engines, seen, anthropicEngine(env.anthropicKey, anthropicStrong, { maxTokens: 4096 }));
    }
    if (env.geminiKey) {
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, geminiFast, { maxOutputTokens: 3072, thinkingLevel: "medium" }));
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, DEFAULT_GEMINI_PINNED_FLASH, { maxOutputTokens: 3072, thinkingLevel: "low" }));
    }
    appendOpenRouterEngines(engines, env);
    return engines;
  }

  if (task === "photo") {
    if (env.geminiKey) {
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, geminiStrong, { maxOutputTokens: 3072, thinkingLevel: "low" }));
    }
    if (env.anthropicKey) {
      pushUniqueEngine(engines, seen, anthropicEngine(env.anthropicKey, anthropicStrong, { maxTokens: 4096 }));
    }
    if (env.geminiKey) {
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, geminiFast, { maxOutputTokens: 2048, thinkingLevel: "low" }));
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, DEFAULT_GEMINI_PINNED_FLASH, { maxOutputTokens: 2048, thinkingLevel: "low" }));
    }
    return engines;
  }

  if (task === "structured") {
    if (env.geminiKey) {
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, geminiFast, { maxOutputTokens: 2048, thinkingLevel: "low" }));
      pushUniqueEngine(engines, seen, geminiEngine(env.geminiKey, DEFAULT_GEMINI_PINNED_FLASH, { maxOutputTokens: 2048, thinkingLevel: "low" }));
    }
    if (env.anthropicKey) {
      pushUniqueEngine(engines, seen, anthropicEngine(env.anthropicKey, anthropicFast, { maxTokens: 2048 }));
      pushUniqueEngine(engines, seen, anthropicEngine(env.anthropicKey, anthropicStrong, { maxTokens: 4096 }));
    }
    return engines;
  }

  if (env.anthropicKey) {
    engines.push(anthropicEngine(env.anthropicKey, anthropicStrong));
  }

  /*
   * Two Gemini entries: the alias first, a pinned id behind it.
   *
   * "gemini-flash-latest" is an alias, chosen so that a model retirement does
   * not take the assistant down — the failure that cost the OpenRouter chain
   * twice, argued at length above. But an alias is Google's pointer, not ours.
   * It has been repointed before, and when one goes it answers 404, which from
   * outside the deployment is indistinguishable from a bad key.
   *
   * The pinned id costs nothing to carry, and note why it is safe here when the
   * equivalent was the bug for OpenRouter: these are two separate requests, so
   * a stale id fails only its own call. OpenRouter validates its whole `models`
   * array before routing, which is what made a list there only as reliable as
   * its worst entry.
   *
   * The pin is only worth carrying while it answers. "gemini-2.5-flash" began
   * answering 404 ("no longer available to new users") in September, so on
   * 25 September, when the alias was overloaded (503), both Gemini entries
   * failed and the visitor got no model answer at all. The 404 itself named
   * the successor, and that is the pin now.
   */
  if (env.geminiKey) {
    engines.push(geminiEngine(env.geminiKey));
    engines.push(geminiEngine(env.geminiKey, DEFAULT_GEMINI_PINNED_FLASH));
  }

  appendOpenRouterEngines(engines, env);

  return engines;
}

/**
 * Tries each engine in turn and returns the first answer.
 *
 * Returns null only when every engine has been tried and failed, which is the
 * caller's signal to fall back to the knowledge base rather than to error. The
 * attempts are carried on the result so a chain that limped to an answer is
 * visible in the logs rather than looking identical to a clean first hit.
 */
/**
 * إجابةٌ بلغةٍ أخرى ليست إجابةً رديئة، بل إجابةٌ فاشلة.
 *
 * WHAT THIS IS FOR
 *
 * On 6 September 2026 the assistant answered a Sudanese farmer with this:
 *
 *     أنا مساعد سوداقري، و悉悉ُك في منصة سوداقري
 *     فتأتي رية الإشعاع不是在 موعد ثابت
 *     أو في فهم opportunities on the platform
 *
 * Han characters mid-word, and an English clause inside an Arabic sentence.
 * The free OpenRouter pool leans on models trained mostly on Chinese and
 * English, and under a long Arabic system prompt they leak the script they know
 * best. It answered `200`, so nothing anywhere treated it as a failure.
 *
 * WHY THE CHAIN IS THE RIGHT PLACE
 *
 * There is already machinery for "this engine did not produce a usable answer":
 * it tries the next one. A wrong-script answer belongs in that category rather
 * than in a new one — and the standby that follows may well be fine, because
 * the fault is this model's, not the request's.
 *
 * WHY CJK IS AN ABSOLUTE BAR AND LATIN IS A RATIO
 *
 * A Han, Kana or Hangul character has no legitimate place in an answer about
 * Sudanese agriculture — one is enough to condemn the whole reply.
 *
 * Latin is different, and a flat ban would be wrong: `FAO-56`, `NASA POWER`,
 * `SoilGrids`, `Ca(H2PO4)2` and Latin binomials are the platform's own
 * vocabulary and appear in its best answers. What is not acceptable is Latin
 * carrying the *sentence*. So the test is proportion, and the threshold is set
 * loose deliberately: those citations are a handful of characters in hundreds,
 * nowhere near a third, while «فهم opportunities on the platform» is a clause.
 * A guard that fires on a correct answer costs more than one that misses a bad
 * one, because the reader never learns why the assistant went quiet.
 */
const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/;
/**
 * How much of the other script a reply may carry. Latin in an Arabic answer is
 * held to a third (see above). Arabic in an English answer is allowed more: the
 * engines read the platform's knowledge in Arabic and an English answer quotes
 * it — a title, an excerpt, a crop's local name — while the reply that must be
 * refused, one written wholly in Arabic, is nine-tenths Arabic or more.
 */
const FOREIGN_SHARE_LIMIT: Record<"ar" | "en", number> = { ar: 0.35, en: 0.6 };

/**
 * The script the reader is reading in. Arabic by default; English when the
 * visitor reads the site in English (the assistant asks the engines for an
 * English answer then, and translates the platform's own Arabic answers).
 *
 * The test is the same either way round. Until 3 November 2026 it knew only
 * Arabic, so every English answer the assistant had asked for was thrown away
 * as "100% Latin letters" — after it had been paid for, by every engine in the
 * chain (public-api-1 in the audit of that day). For an English reader, Arabic
 * carrying the sentence is the wrong script, and a Latin answer is the right one.
 */
export type AnswerScript = "ar" | "en";

export function wrongScriptReason(text: string, expect: AnswerScript = "ar"): string | null {
  if (CJK.test(text)) {
    return "answer contains CJK characters";
  }

  const arabic = (text.match(/[؀-ۿ]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const letters = arabic + latin;

  // نصٌّ بلا حروفٍ أصلاً — رقمٌ أو رمز — لا يُحكم عليه بنسبةٍ مقامُها صفر.
  if (letters === 0) return null;

  const foreign = expect === "en" ? arabic : latin;
  if (foreign / letters > FOREIGN_SHARE_LIMIT[expect]) {
    const name = expect === "en" ? "Arabic" : "Latin";
    return `answer is ${Math.round((foreign / letters) * 100)}% ${name} letters`;
  }

  return null;
}

export async function generateWithFallback(
  engines: Engine[],
  system: string,
  user: string,
  image?: EngineImage,
  expect: AnswerScript = "ar",
): Promise<{ result: EngineResult | null; attempts: EngineAttempt[] }> {
  const attempts: EngineAttempt[] = [];

  // With a photo attached only the engines that can look at it are in the
  // chain. None configured is recorded as an attempt, so the caller's message
  // names the real reason rather than "every engine failed".
  const usable = image ? engines.filter((e) => e.generateWithImage) : engines;
  if (image && usable.length === 0) {
    attempts.push({ engine: "-", reason: "no engine that reads images is configured" });
  }

  for (const engine of usable) {
    try {
      const text = image ? await engine.generateWithImage!(system, user, image) : await engine.generate(system, user);

      // ويُعامَل كفشلِ محرّك لا كفشلِ طلب: الاحتياطيُّ بعده قد يُحسن.
      const wrong = wrongScriptReason(text, expect);
      if (wrong) throw new EngineFailure(wrong);

      return { result: { text, engine: engine.name, attempts }, attempts };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`assistant: engine ${engine.name} failed — ${reason}`);
      attempts.push({ engine: engine.name, reason });
    }
  }

  return { result: null, attempts };
}

export interface StructuredEngineResult<T> {
  data: T;
  engine: string;
  attempts: EngineAttempt[];
}

/**
 * Extracts a JSON value from a model's raw output, tolerating optional markdown
 * code fences or surrounding whitespace while rejecting unparseable text.
 */
export function extractJsonValue(raw: string): unknown {
  const trimmed = raw.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(unfenced.slice(start, end + 1));
      } catch {
        // fall through
      }
    }
    throw new EngineFailure("invalid JSON response");
  }
}

/**
 * Runs structured JSON generation across the engine chain, validating every
 * candidate with `parse` (and optional script guard) before accepting it.
 * Invalid JSON or schema mismatches are treated as engine failures so the next
 * provider in the chain gets a turn.
 */
export async function generateStructuredWithFallback<T>(
  engines: Engine[],
  system: string,
  user: string,
  schema: JsonSchema,
  parse: (raw: unknown) => T | null,
  options?: {
    image?: EngineImage;
    expect?: AnswerScript;
    scriptText?: (value: T) => string;
  },
): Promise<{ result: StructuredEngineResult<T> | null; attempts: EngineAttempt[] }> {
  const attempts: EngineAttempt[] = [];
  const image = options?.image;
  const usable = engines.filter((e) =>
    image ? Boolean(e.generateJson && e.generateWithImage) : Boolean(e.generateJson),
  );
  if (usable.length === 0) {
    attempts.push({
      engine: "-",
      reason: image
        ? "no structured vision engine is configured"
        : "no structured JSON engine is configured",
    });
  }

  for (const engine of usable) {
    try {
      const raw = await engine.generateJson!(system, user, schema, image);
      const parsedJson = extractJsonValue(raw);
      const data = parse(parsedJson);
      if (data === null) {
        throw new EngineFailure("structured response failed schema validation");
      }
      if (options?.scriptText) {
        const wrong = wrongScriptReason(options.scriptText(data), options.expect ?? "ar");
        if (wrong) throw new EngineFailure(wrong);
      }
      return { result: { data, engine: engine.name, attempts }, attempts };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`assistant: structured engine ${engine.name} failed — ${reason}`);
      attempts.push({ engine: engine.name, reason });
    }
  }

  return { result: null, attempts };
}
