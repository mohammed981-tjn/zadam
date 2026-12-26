import type { EngineImage, JsonSchema } from "@/lib/engines";

/*
 * «صوّر وأسأل» (البند ١١٩): a photo of a plant, a field or an animal.
 *
 * The reading is a general model's, so the prompt makes it say what it sees
 * before what it thinks, give the likely causes as possibilities with what
 * would tell them apart, and end with who to call. It is never a diagnosis
 * and never names a pesticide dose: the plant protection officer and the vet
 * are the ones who examine, and the answer sends the reader to them.
 */
export const PHOTO_SYSTEM_PROMPT = `أنت "مساعد سوداقري" لمنصّة "سوداقري" الزراعيّة في السودان. أرسل لك الزائر صورةً من حقله أو قطيعه، وربّما سؤالاً معها.

اقرأ الصورة بهذا الترتيب، وبعربيّة فصحى بسيطة يفهمها مزارع:
1) ما الذي يظهر فعلاً في الصورة: النبات أو الحيوان، والجزء المصوَّر، وما العلامات المرئيّة (بقع، اصفرار، ذبول، حشرات، ثقوب، تورّم، إفرازات، نحول…). لا تذكر ما لا تراه.
2) الاحتمالات: ما الذي يمكن أن يسبّب هذه العلامات، من الأرجح إلى الأقلّ، وما يميّز كلّ احتمالٍ عن الآخر (ما ينظر إليه المزارع في الحقل أو في الحيوان ليعرف أيّها).
3) ما يُعمل الآن: خطوات عمليّة لا ضرر فيها (عزل الحيوان، إزالة النباتات المصابة، تحسين الريّ أو الصرف، أخذ عيّنة…). لا تذكر جرعة مبيدٍ أو دواء، ولا تسمّ منتجاً تجاريّاً؛ قل إنّ المبيد يُختار من المسجَّل لدى المجلس القوميّ للمبيدات، والدواء يصفه البيطريّ.
4) من يُسأل: المرشد الزراعيّ أو وقاية النباتات في الولاية للنبات، والطبيب البيطريّ أو إدارة الثروة الحيوانيّة للحيوان، وأيّ علامةٍ تستوجب الاتّصال فوراً (نفوق متعدّد، انتشار سريع، أعراض عصبيّة…).

قواعد:
- ابدأ بجملة: "هذه قراءةٌ عامّة للصورة، لا تشخيص." ولا تقل أبداً إنّك متأكّد.
- إن كانت الصورة غير واضحة أو لا تخصّ الزراعة قل ذلك، واطلب صورةً أقرب أو من زاويةٍ أخرى، وقل ما يُصوَّر (الورقة من الوجهين، الساق، الجذر، الحيوان كلّه ثمّ الجزء المصاب).
- إن أرفقت المنصّة معلوماتٍ من قاعدة معرفتها فاستعملها واذكر أنّها من قاعدة سوداقري.
- نصّ عاديّ بلا رموز تنسيق، وبلا قوائم بشرطات؛ عناوين الأقسام الأربعة كلمات عاديّة.`;

export const PHOTO_DEFAULT_QUESTION = "ما الذي يظهر في الصورة، وما نصيحتك؟";
export const PHOTO_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
/** Base64 of about a megabyte: the widget sends a 1024-pixel JPEG, well under this. */
export const PHOTO_MAX_BASE64 = 1_500_000;

export function readImage(raw: unknown): EngineImage | null | "bad" {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") return "bad";
  const { mime, data } = raw as { mime?: unknown; data?: unknown };
  if (typeof mime !== "string" || !PHOTO_MIMES.has(mime)) return "bad";
  if (typeof data !== "string" || data.length === 0 || data.length > PHOTO_MAX_BASE64 || !/^[A-Za-z0-9+/]+=*$/.test(data)) return "bad";
  return { mime, data };
}

/* ------------------------------------------------------------------ *
 * Structured Outputs for «صوّر وأسأل» (البند ٢١٠)
 * ------------------------------------------------------------------ */

export type PhotoSubject = "plant" | "animal" | "field" | "unclear" | "non_agricultural";
export type PhotoUrgency = "normal" | "soon" | "urgent";

export interface PhotoReading {
  subject: PhotoSubject;
  clear_photo: boolean;
  observations: string;
  possibilities: string[];
  safe_next_steps: string[];
  urgency: PhotoUrgency;
  who_to_consult: string;
  retake_tip: string | null;
}

const SUBJECTS = new Set<PhotoSubject>(["plant", "animal", "field", "unclear", "non_agricultural"]);
const URGENCIES = new Set<PhotoUrgency>(["normal", "soon", "urgent"]);

export const PHOTO_READING_SCHEMA: JsonSchema = {
  type: "OBJECT",
  properties: {
    subject: {
      type: "STRING",
      enum: ["plant", "animal", "field", "unclear", "non_agricultural"],
      description: "What the photo shows.",
    },
    clear_photo: {
      type: "BOOLEAN",
      description: "Whether the photo is sharp enough to inspect.",
    },
    observations: {
      type: "STRING",
      description: "What is visibly present in the photo only — never invent unseen details.",
    },
    possibilities: {
      type: "ARRAY",
      items: { type: "STRING" },
      description: "Likely causes ordered from most to least likely, with what distinguishes each in the field.",
    },
    safe_next_steps: {
      type: "ARRAY",
      items: { type: "STRING" },
      description: "Safe, practical actions right now. Never include a pesticide or drug dosage or commercial product name.",
    },
    urgency: {
      type: "STRING",
      enum: ["normal", "soon", "urgent"],
      description: "urgent only when signs suggest mass mortality, rapid spread, or severe/neurological symptoms.",
    },
    who_to_consult: {
      type: "STRING",
      description: "Who should inspect in person (state agricultural extension / plant protection officer, or veterinarian / animal resources office).",
    },
    retake_tip: {
      type: "STRING",
      nullable: true,
      description: "What angle or closer shot would help if unclear; null when clear.",
    },
  },
  required: [
    "subject",
    "clear_photo",
    "observations",
    "possibilities",
    "safe_next_steps",
    "urgency",
    "who_to_consult",
  ],
};

export const PHOTO_STRUCTURED_PROMPT = `${PHOTO_SYSTEM_PROMPT}

أخرج الجواب ككائن JSON مطابق للمخطط المطلوب فقط:
- اكتب كل الحقول النصية بلغة الزائر (العربية الفصحى البسيطة، أو الإنجليزية إن طُلب ذلك).
- لا تضع رموز تنسيق مثل ** أو # داخل النصوص.
- لا تذكر أبداً جرعة مبيد أو دواء ولا اسماً تجارياً في أي حقل.`;

const cleanText = (v: unknown, max: number): string =>
  typeof v === "string" ? v.replace(/[*#_`]+/g, "").trim().slice(0, max) : "";

const cleanList = (v: unknown, maxItems: number, maxLen: number): string[] => {
  if (!Array.isArray(v)) return [];
  return v
    .map((item) => cleanText(item, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
};

/** Validates and normalises the structured JSON returned by an engine for a photo. */
export function parsePhotoReading(raw: unknown): PhotoReading | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const subject = r.subject as PhotoSubject;
  const urgency = r.urgency as PhotoUrgency;
  if (!SUBJECTS.has(subject) || !URGENCIES.has(urgency)) return null;
  if (typeof r.clear_photo !== "boolean") return null;

  const observations = cleanText(r.observations, 800);
  const who = cleanText(r.who_to_consult, 400);
  if (!observations || !who) return null;

  const possibilities = cleanList(r.possibilities, 5, 320);
  const safeNextSteps = cleanList(r.safe_next_steps, 5, 320);
  const retakeRaw = cleanText(r.retake_tip, 300);

  if (r.clear_photo && subject !== "non_agricultural" && subject !== "unclear" && possibilities.length === 0) {
    return null;
  }

  return {
    subject,
    clear_photo: r.clear_photo,
    observations,
    possibilities,
    safe_next_steps: safeNextSteps,
    urgency,
    who_to_consult: who,
    retake_tip: retakeRaw || null,
  };
}

/** Concatenates the human-readable fields so the script guard can inspect them. */
export function photoReadingScriptText(reading: PhotoReading): string {
  return [
    reading.observations,
    ...reading.possibilities,
    ...reading.safe_next_steps,
    reading.who_to_consult,
    reading.retake_tip ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Formats a validated PhotoReading into the platform's plain-text four-section
 * answer, always beginning with the non-diagnosis disclaimer so every client
 * (web, mobile, speech synthesis) gets the same safe structure.
 */
export function formatPhotoReading(reading: PhotoReading, locale: "ar" | "en" = "ar"): string {
  const isEn = locale === "en";
  const sections: string[] = [
    isEn
      ? "This is a general reading of the photo, not a diagnosis."
      : "هذه قراءةٌ عامّة للصورة، لا تشخيص.",
    `${isEn ? "What appears in the photo" : "ما يظهر في الصورة"}: ${reading.observations}`,
  ];

  if (reading.possibilities.length > 0) {
    sections.push(
      `${isEn ? "Possibilities" : "الاحتمالات"}:\n${reading.possibilities.join("\n")}`,
    );
  }
  if (reading.safe_next_steps.length > 0) {
    sections.push(
      `${isEn ? "Safe steps right now" : "ما يُعمل الآن"}:\n${reading.safe_next_steps.join("\n")}`,
    );
  }
  sections.push(`${isEn ? "Who to consult" : "من يُسأل"}: ${reading.who_to_consult}`);

  if (reading.retake_tip && (!reading.clear_photo || reading.subject === "unclear")) {
    sections.push(`${isEn ? "For a clearer photo" : "لصورة أوضح"}: ${reading.retake_tip}`);
  }

  return sections.join("\n\n").trim();
}
