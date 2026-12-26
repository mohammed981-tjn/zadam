/**
 * قراءة صورة الفاتورة أو الإيصال بالذكاء الاصطناعي (البند ٢١٠):
 * يُخرج مسوّدة قيدٍ منظّمة (JSON Schema) يراجعها صاحب الدفتر أو مُعِدّه قبل الترحيل.
 *
 * Pure, no database, no posting. The model never writes to the ledger and never
 * invents an account code: every suggested account is checked against the book's
 * real postable chart, every amount goes through `parseAmount` (exact minor
 * units, no floats), and any date after `today` or invalid is dropped rather
 * than guessed.
 */

import type { JsonSchema } from "@/lib/engines";
import {
  isMoneyAccount,
  postableAccounts,
  type ChartAccount,
  type LineInput,
} from "./journal";
import {
  isCurrency,
  minorToDecimal,
  normaliseNumber,
  parseAmount,
  type CurrencyCode,
} from "./money";

export type ReceiptConfidence = "high" | "medium" | "low";

export interface ReceiptDraft {
  date: string | null;
  currency: CurrencyCode | null;
  /** Exact decimal string validated by `parseAmount`, e.g. "250.00" or "45000.00". */
  amount: string | null;
  memo: string | null;
  vendor: string | null;
  /** Suggested debit account (expense / inventory / asset) from the book's chart. */
  suggestedAccount: string | null;
  /** Suggested credit money account (cash / bank / wallet) from the book's chart. */
  suggestedMoneyAccount: string | null;
  confidence: ReceiptConfidence;
  notes: string | null;
}

export const RECEIPT_EXTRACT_SCHEMA: JsonSchema = {
  type: "OBJECT",
  properties: {
    date: {
      type: "STRING",
      nullable: true,
      description: "Receipt date in YYYY-MM-DD format if clearly printed, otherwise null.",
    },
    currency: {
      type: "STRING",
      enum: ["USD", "SDG"],
      nullable: true,
      description: "SDG for Sudanese pounds (ج.س / جنيه), USD for US dollars ($ / دولار), or null if unclear.",
    },
    amount: {
      type: "STRING",
      nullable: true,
      description: "Total payable amount as plain digits with optional two decimals (e.g. '45000' or '250.50'), no currency symbol; null if unreadable.",
    },
    memo: {
      type: "STRING",
      nullable: true,
      description: "Short description of what was bought or paid (items, quantities, vendor), max 160 chars.",
    },
    vendor: {
      type: "STRING",
      nullable: true,
      description: "Supplier or shop name if visible, otherwise null.",
    },
    suggested_account: {
      type: "STRING",
      nullable: true,
      description: "Best matching postable account code from the provided chart for the expense/inventory/asset side, or null if unsure.",
    },
    suggested_money_account: {
      type: "STRING",
      nullable: true,
      description: "Best matching cash/bank/wallet account code from the provided chart if payment method is shown, or null.",
    },
    confidence: {
      type: "STRING",
      enum: ["high", "medium", "low"],
      description: "Overall legibility and extraction confidence.",
    },
    notes: {
      type: "STRING",
      nullable: true,
      description: "Short note for the human reviewer if anything is blurred, handwritten, or ambiguous.",
    },
  },
  required: ["confidence"],
};

export const RECEIPT_SYSTEM_PROMPT = `أنت مساعد قراءة فواتير وإيصالات زراعية لمنصة سوداقري في السودان.
اقرأ صورة الفاتورة أو الإيصال وأخرج كائن JSON مطابقاً للمخطط المطلوب فقط.

قواعد صارمة:
- اقرأ فقط ما هو ظاهر في الصورة. لا تخمّن مبلغاً ولا تاريخاً غير مقروء؛ ضع null بدلاً من التخمين.
- إن كانت العملة بالجنيه السوداني (جنيه، ج.س، ج.سوداني، SDG) فاجعل currency = "SDG". وإن كانت بالدولار ($، دولار، USD) فاجعلها "USD".
- اجعل amount الإجمالي النهائي بأرقام إنجليزية عادية فقط بدون رمز عملة (مثل "125000" أو "250.50").
- اختر suggested_account وsuggested_money_account فقط من رموز الحسابات المرفقة في القائمة؛ إن لم يتضح الحساب فضع null.
- اكتب memo وnotes بلغة المستخدم المطلوبة وبدون أي رموز تنسيق.`;

const CONFIDENCES = new Set<ReceiptConfidence>(["high", "medium", "low"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const cleanStr = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/[*#_`]+/g, "").replace(/\s+/g, " ").trim().slice(0, max);
  return s.length > 0 ? s : null;
};

function normaliseCurrency(raw: unknown): CurrencyCode | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  if (isCurrency(s)) return s;
  if (/SDG|ج\.?س|جنيه|سودان/i.test(raw)) return "SDG";
  if (/USD|US\$|\$|دولار/i.test(raw)) return "USD";
  return null;
}

function normaliseDate(raw: unknown, today: string): string | null {
  if (typeof raw !== "string") return null;
  const s = normaliseNumber(raw.trim());
  if (!ISO_DATE_RE.test(s)) return null;
  const parsed = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== s) {
    return null;
  }
  if (s < "2000-01-01" || s > today) return null;
  return s;
}

function normaliseAmount(raw: unknown, currency: CurrencyCode): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = typeof raw === "number" ? (Number.isFinite(raw) ? String(raw) : "") : raw;
  const cleaned = text.replace(/[$€£]|ج\.?س\.?|SDG|USD|دولار|جنيه/gi, "").trim();
  const minor = parseAmount(cleaned, currency);
  if (minor === null || minor <= BigInt(0)) return null;
  return minorToDecimal(minor, currency);
}

/** Builds a compact, prompt-safe account list from the user's real chart of accounts. */
export function buildReceiptUserPrompt(
  chart: readonly ChartAccount[],
  today: string,
  locale: "ar" | "en",
): string {
  const usable = postableAccounts(chart);
  const money = usable.filter(isMoneyAccount);
  const nonMoney = usable.filter((a) => !isMoneyAccount(a));

  const formatList = (list: ChartAccount[]) =>
    list
      .slice(0, 80)
      .map((a) => `${a.code}: ${a.name_ar} (${a.name_en}) [${a.type}${a.currency ? `, ${a.currency}` : ""}]`)
      .join("\n");

  return [
    `لغة البيان والملاحظات المطلوبة: ${locale === "en" ? "English" : "العربية البسيطة"}.`,
    `تاريخ اليوم (حد أقصى للتاريخ): ${today}.`,
    nonMoney.length > 0 ? `حسابات المصروفات/المخزون/الأصول المتاحة (اختر suggested_account منها فقط):\n${formatList(nonMoney)}` : "",
    money.length > 0 ? `حسابات النقد/البنك/المحافظ المتاحة (اختر suggested_money_account منها فقط):\n${formatList(money)}` : "",
    "اقرأ صورة الفاتورة/الإيصال المرفقة وأخرج المسوّدة كـ JSON.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Validates and sanitises a model's JSON receipt extraction against the book's
 * real chart of accounts and Sudagri's exact minor-unit money rules.
 */
export function parseReceiptDraft(
  raw: unknown,
  chart: readonly ChartAccount[],
  today: string,
): ReceiptDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const confidence = r.confidence as ReceiptConfidence;
  if (!CONFIDENCES.has(confidence)) return null;

  const currency = normaliseCurrency(r.currency);
  const amount = normaliseAmount(r.amount, currency ?? "SDG");
  const date = normaliseDate(r.date, today);
  const vendor = cleanStr(r.vendor, 100);
  const memo = cleanStr(r.memo, 200);
  const notes = cleanStr(r.notes, 240);

  // Reject a completely empty read so the fallback engine gets a turn.
  if (!amount && !memo && !vendor && !date) return null;

  const usable = new Map(postableAccounts(chart).map((a) => [a.code, a]));

  const rawAcc = typeof r.suggested_account === "string" ? normaliseNumber(r.suggested_account) : "";
  const acc = usable.get(rawAcc);
  const suggestedAccount =
    acc && !isMoneyAccount(acc) && (!acc.currency || !currency || acc.currency === currency)
      ? acc.code
      : null;

  const rawMoney = typeof r.suggested_money_account === "string" ? normaliseNumber(r.suggested_money_account) : "";
  const moneyAcc = usable.get(rawMoney);
  const suggestedMoneyAccount =
    moneyAcc && isMoneyAccount(moneyAcc) && (!moneyAcc.currency || !currency || moneyAcc.currency === currency)
      ? moneyAcc.code
      : null;

  return {
    date,
    currency,
    amount,
    memo,
    vendor,
    suggestedAccount,
    suggestedMoneyAccount,
    confidence,
    notes,
  };
}

/**
 * Converts a validated ReceiptDraft into two balanced draft journal lines
 * (Debit expense/inventory/asset, Credit cash/bank/wallet) for the human to
 * review and edit in JournalEntryForm.
 */
export function receiptToLines(draft: ReceiptDraft, chart: readonly ChartAccount[]): LineInput[] {
  const usable = postableAccounts(chart);
  const defaultMoney =
    draft.suggestedMoneyAccount ??
    usable.find((a) => a.system_key === "cash_on_hand" && (!a.currency || !draft.currency || a.currency === draft.currency))?.code ??
    usable.find((a) => isMoneyAccount(a) && (!a.currency || !draft.currency || a.currency === draft.currency))?.code ??
    "";

  const amount = draft.amount ?? "";
  return [
    { account: draft.suggestedAccount ?? "", side: "D", amount },
    { account: defaultMoney, side: "C", amount },
  ];
}
