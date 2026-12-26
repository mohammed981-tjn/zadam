/**
 * قراءة صور فواتير وإيصالات الدفتر (البند ٢١٠):
 * يتحقّق أنّ المسوّدة المستخرَجة تقبل فقط الحسابات القابلة للترحيل من شجرة الدفتر،
 * وتلتزم بقواعد المال والتاريخ، وأنّ المسار محميّ بالدخول وحدّ المعدّل والميزانيّة ولا يرحّل شيئاً وحده.
 *
 *   npx tsx scripts/verify-receipt-extract.ts
 */

import { readFileSync } from "node:fs";
import type { ChartAccount } from "../src/lib/ledger/journal";
import {
  buildReceiptUserPrompt,
  parseReceiptDraft,
  RECEIPT_EXTRACT_SCHEMA,
  receiptToLines,
} from "../src/lib/ledger/receiptExtract";

let fail = 0;
const ok = (c: boolean, m: string) => {
  console.log(`  ${c ? "PASS" : "FAIL"}  ${m}`);
  if (!c) fail++;
};

const acc = (
  code: string,
  type: ChartAccount["type"],
  postable = true,
  system_key: string | null = null,
  extra: Partial<ChartAccount> = {},
): ChartAccount => ({
  code,
  parent_code: null,
  name_ar: `حساب ${code}`,
  name_en: `Account ${code}`,
  type,
  postable,
  active: true,
  system_key,
  currency: null,
  provider: null,
  ...extra,
});

const chart: ChartAccount[] = [
  acc("11", "asset", false),
  acc("1110", "asset", true, "cash_on_hand", { provider: "cash" }),
  acc("1140", "asset", true, null, { provider: "bankak", currency: "SDG" }),
  acc("1310", "asset", true, "inventory_inputs"),
  acc("5110", "expense", true, "cost_seeds"),
  acc("5120", "expense", true, "cost_fertilizer"),
  acc("5195", "expense", true, "cost_other", { active: false }),
  acc("9110", "equity", true, "memo_agreements"),
];

const today = "2026-12-25";

console.log("=== أ) استخراج الفاتورة والتحقّق من الحقول ===");
ok(RECEIPT_EXTRACT_SCHEMA.type === "OBJECT", "receipt JSON schema is defined");

const valid = parseReceiptDraft(
  {
    date: "٢٠٢٦-١٢-٢٠",
    currency: "ج.س",
    amount: "٤٥٬٠٠٠",
    memo: "شراء **5 جوالات يوريا** من سوق ود مدني",
    vendor: "متجر النيل الزراعي",
    suggested_account: "٥١٢٠",
    suggested_money_account: "1140",
    confidence: "high",
    notes: null,
  },
  chart,
  today,
);
ok(
  valid !== null &&
    valid.date === "2026-12-20" &&
    valid.currency === "SDG" &&
    valid.amount === "45000.00" &&
    valid.suggestedAccount === "5120" &&
    valid.suggestedMoneyAccount === "1140" &&
    valid.memo === "شراء 5 جوالات يوريا من سوق ود مدني",
  "Arabic-Indic digits, SDG aliases, and valid chart accounts normalise cleanly",
);

const lines = valid ? receiptToLines(valid, chart) : [];
ok(
  lines.length === 2 &&
    lines[0].side === "D" &&
    lines[0].account === "5120" &&
    lines[0].amount === "45000.00" &&
    lines[1].side === "C" &&
    lines[1].account === "1140" &&
    lines[1].amount === "45000.00",
  "receiptToLines maps a validated draft into balanced debit/credit lines",
);

console.log("\n=== ب) رفض الحسابات والأرقام والتواريخ غير الصالحة ===");
const badAccounts = parseReceiptDraft(
  {
    date: "2026-12-30", // future date -> nulled
    currency: "USD",
    amount: "$250.50",
    memo: "بذور قمح",
    vendor: null,
    suggested_account: "11", // group header -> nulled
    suggested_money_account: "1140", // SDG-only bankak account on USD receipt -> nulled
    confidence: "medium",
    notes: "التاريخ غير واضح",
  },
  chart,
  today,
);
ok(
  badAccounts !== null &&
    badAccounts.date === null &&
    badAccounts.currency === "USD" &&
    badAccounts.amount === "250.50" &&
    badAccounts.suggestedAccount === null &&
    badAccounts.suggestedMoneyAccount === null,
  "future dates, parent group accounts, and currency-mismatched money accounts are dropped safely",
);

const fallbackLines = badAccounts ? receiptToLines(badAccounts, chart) : [];
ok(
  fallbackLines[1]?.account === "1110",
  "when money account is absent, receiptToLines defaults credit side to cash_on_hand",
);

const swapped = parseReceiptDraft(
  {
    currency: "USD",
    amount: "100",
    memo: "اختبار",
    suggested_account: "1110", // money account in debit expense slot -> nulled
    suggested_money_account: "5110", // expense in credit money slot -> nulled
    confidence: "low",
  },
  chart,
  today,
);
ok(
  swapped !== null && swapped.suggestedAccount === null && swapped.suggestedMoneyAccount === null,
  "money accounts cannot fill suggestedAccount and expense accounts cannot fill suggestedMoneyAccount",
);

const inactiveOrStat = parseReceiptDraft(
  {
    currency: "USD",
    amount: "50",
    memo: "اختبار",
    suggested_account: "5195", // inactive
    suggested_money_account: "9110", // statistical
    confidence: "low",
  },
  chart,
  today,
);
ok(
  inactiveOrStat !== null && inactiveOrStat.suggestedAccount === null && inactiveOrStat.suggestedMoneyAccount === null,
  "inactive and 9xxx statistical accounts are never suggested",
);

const badMoney = parseReceiptDraft(
  {
    currency: "USD",
    amount: "12.345", // 3 decimals rejected by parseAmount
    memo: "اختبار",
    confidence: "low",
  },
  chart,
  today,
);
ok(badMoney !== null && badMoney.amount === null, "amounts with more than 2 decimals are rejected rather than rounded");

ok(
  parseReceiptDraft({ confidence: "low", amount: null, memo: null, vendor: null, date: null }, chart, today) === null,
  "a completely empty extraction returns null so the fallback engine can run",
);
ok(parseReceiptDraft({ confidence: "certain", amount: "10", memo: "x" }, chart, today) === null, "invalid confidence enum is rejected");

const prompt = buildReceiptUserPrompt(chart, today, "ar");
ok(prompt.includes("5120") && prompt.includes("1140") && !prompt.includes("5195") && !prompt.includes("9110"), "user prompt lists only postable active non-9xxx accounts");

console.log("\n=== ج) حراس الأمان على مسار /api/books/receipt ===");
const route = readFileSync("src/app/api/books/receipt/route.ts", "utf8");
ok(/supabase\.auth\.getUser\(\)/.test(route) && /status:\s*401/.test(route), "route requires authenticated user (401)");
ok(/writableBooks\(supabase,\s*user\.id\)/.test(route) && /status:\s*403/.test(route), "route checks book write access (403) and loads real chart server-side");
ok(/checkRateLimit\("receipt"/.test(route) && /checkModelBudget\(/.test(route), "route enforces fail-closed rate limit and daily model budget");
ok(/readImage\(/.test(route), "route validates image MIME and size via readImage");
ok(!/ledger_entry_submit|ledger_post|submitEntry/.test(route), "route never posts to the ledger — draft suggestion only");

if (fail) {
  console.error(`\n${fail} check(s) failed`);
  process.exit(1);
}
console.log("\nreceipt extract: all checks passed");
