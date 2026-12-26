import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getLocale } from "@/lib/locale";
import { tr } from "@/lib/i18n";
import { readImage } from "@/lib/assistantPhoto";
import {
  buildEngines,
  engineEnvFromProcess,
  generateStructuredWithFallback,
} from "@/lib/engines";
import { checkModelBudget, checkRateLimit, clientAddress } from "@/lib/rateLimit";
import { loadChart, writableBooks } from "@/lib/ledger/journalLoad";
import { ledgerToday } from "@/lib/ledger/today";
import {
  buildReceiptUserPrompt,
  parseReceiptDraft,
  RECEIPT_EXTRACT_SCHEMA,
  RECEIPT_SYSTEM_PROMPT,
} from "@/lib/ledger/receiptExtract";

/**
 * قراءة صورة فاتورة أو إيصال لتعبئة مسوّدة قيد يوميّة (البند ٢١٠).
 *
 * Security & accounting invariants:
 * - Authenticated user only (401 without session), and must have write access
 *   to the named book (never trusts a chart sent by the browser).
 * - Fail-closed rate limit and daily model budget in front of paid APIs.
 * - Read-only AI suggestion: never posts to the ledger; the user reviews and
 *   submits the draft through the normal journal form and database guards.
 */
export async function POST(req: NextRequest) {
  const locale = await getLocale();
  const t = (ar: string, en: string) => tr(locale, ar, en);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json(
      { error: t("انتهت جلستك. ادخل من جديد.", "Your session ended. Sign in again.") },
      { status: 401 },
    );
  }

  let body: { bookId?: unknown; image?: unknown };
  try {
    body = (await req.json()) as { bookId?: unknown; image?: unknown };
  } catch {
    return NextResponse.json({ error: t("طلبٌ غير صالح.", "Invalid request.") }, { status: 400 });
  }

  const bookId = typeof body.bookId === "string" ? body.bookId.trim() : "";
  if (!bookId) {
    return NextResponse.json({ error: t("حدّد الدفتر أولاً.", "Choose a book first.") }, { status: 400 });
  }

  const image = readImage(body.image);
  if (image === null || image === "bad") {
    return NextResponse.json(
      {
        error: t(
          "الصورة غير صالحة أو أكبر من الحدّ. أرسل صورة JPEG أو PNG أو WebP أصغر.",
          "The photo is invalid or too large. Send a smaller JPEG, PNG, or WebP photo.",
        ),
      },
      { status: 400 },
    );
  }

  const ip = clientAddress(req.headers);
  const verdict = await checkRateLimit("receipt", ip);
  if (!verdict.allowed) {
    return NextResponse.json(
      {
        error:
          verdict.tier === "unavailable"
            ? t("خدمة قراءة الفواتير غير متاحة مؤقتاً. اكتب القيد يدوياً أو حاول بعد قليل.", "Receipt reading is temporarily unavailable. Type the entry manually or try again shortly.")
            : t("طلبات كثيرة خلال دقيقة قصيرة. انتظر قليلاً ثم أعد المحاولة.", "Too many requests in a short minute. Wait a little, then try again."),
      },
      { status: verdict.tier === "unavailable" ? 503 : 429 },
    );
  }

  const books = await writableBooks(supabase, user.id);
  const book = books.find((b) => b.id === bookId && b.kind !== "platform");
  if (!book) {
    return NextResponse.json(
      { error: t("لا تملك صلاحية الكتابة في هذا الدفتر.", "You do not have write access to this book.") },
      { status: 403 },
    );
  }

  const engines = buildEngines(engineEnvFromProcess(), "structured");
  if (engines.length === 0) {
    return NextResponse.json(
      {
        error: t(
          "قراءة الفواتير بالذكاء الاصطناعي غير مفعّلة على هذا النشر حالياً. اكتب القيد يدوياً.",
          "AI receipt reading is not enabled on this deployment right now. Enter the journal lines manually.",
        ),
      },
      { status: 503 },
    );
  }

  const budget = await checkModelBudget(ip);
  if (budget !== "ok") {
    return NextResponse.json(
      {
        error:
          budget === "unavailable"
            ? t("خدمة قراءة الفواتير غير متاحة مؤقتاً. اكتب القيد يدوياً.", "Receipt reading is temporarily unavailable. Enter the journal lines manually.")
            : t("بلغت خدمة الذكاء الاصطناعي حدّها اليومي. اكتب القيد يدوياً أو عُد غداً.", "The AI service has reached its daily limit. Enter the journal lines manually or try tomorrow."),
      },
      { status: budget === "unavailable" ? 503 : 429 },
    );
  }

  const chart = await loadChart(supabase, book.id).catch(() => []);
  const today = ledgerToday();
  const expectScript = locale === "en" ? "en" : "ar";

  const { result, attempts } = await generateStructuredWithFallback(
    engines,
    RECEIPT_SYSTEM_PROMPT,
    buildReceiptUserPrompt(chart, today, expectScript),
    RECEIPT_EXTRACT_SCHEMA,
    (raw) => parseReceiptDraft(raw, chart, today),
    {
      image,
      expect: expectScript,
      scriptText: (d) => [d.memo, d.notes].filter(Boolean).join(" "),
    },
  );

  if (!result) {
    console.error("books/receipt: extraction failed", attempts);
    return NextResponse.json(
      {
        error: t(
          "تعذّرت قراءة الفاتورة بوضوح. التقط صورة أوضح بإضاءة جيدة، أو اكتب القيد يدوياً.",
          "Could not read the receipt clearly. Take a sharper photo in good light, or enter the journal lines manually.",
        ),
      },
      { status: 422 },
    );
  }

  return NextResponse.json({ ok: true, draft: result.data });
}
