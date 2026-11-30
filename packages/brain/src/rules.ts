// Code-level keyword rules (English, Gulf Arabic, Arabizi). Contract: test/gate-set.test.ts header.
//
// These rules are the gate's backstop (plan 9, 13): they must hold every money, commitment, complaint,
// wants-agent and sensitive message even when the model says "routine". They also flag drafts that offer
// money or promise something, and clients asking whether they talk to a bot.
//
// The lists are synonym-heavy (not tuned to the test sentences), but they avoid words with a harmless
// second meaning in property talk: 'asking price', 'how much is the rent', 'lease', 'handover',
// 'payment plan', 'on the phone' (vs 'call me'), 'fix the AC' (vs a promise to fix). One false positive
// costs the agent a tap; one missed promise costs money, so the bias is towards holding.
import type { Category, RuleFlags } from './types';

// ---------------------------------------------------------------- normalisation

// Tatweel and Arabic diacritics (harakat, Quranic marks); removed before matching.
const TATWEEL_DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g;
// Apostrophes: English contractions ("don't", "won’t", "I'll") and Arabizi ("mu'jab").
const APOSTROPHES = /['\u2018\u2019\u02BC`]/g;

/** Arabic letter variants normalised (contract): أ إ آ ٱ -> ا, ة -> ه, ى -> ي, tatweel/diacritics removed. */
function normaliseArabic(text: string): string {
  return text
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627') // أ إ آ ٱ -> ا
    .replace(/\u0629/g, '\u0647') // ة -> ه
    .replace(/\u0649/g, '\u064A') // ى -> ي
    .replace(TATWEEL_DIACRITICS, '');
}

/** Matching form: lower-case, Arabic letters normalised, apostrophes removed. */
function norm(text: string): string {
  return normaliseArabic(text.toLowerCase()).replace(APOSTROPHES, '');
}

// ---------------------------------------------------------------- matchers

interface Rule {
  re: RegExp;
  /** Terms that, when present, cancel the rule (harmless property-talk uses). */
  except?: RegExp;
}

/** Lower-case English/Arabizi term as a whole word: a letter or digit may not touch it. */
function word(term: string): string {
  return `(?<![\\p{L}\\p{N}])${term}(?![\\p{L}\\p{N}])`;
}

/** Arabic terms are plain substrings: Gulf dialect glues particles on (نوقّع، الاكد، خصمها، بتخفض). */
function arTerm(term: string): string {
  return term;
}

/**
 * Builds a rule from English/Arabizi terms (whole words) and Arabic terms (normalised substrings).
 * Terms may carry regex syntax of their own.
 */
function rule(en: string[], ar: string[] = [], except: string[] = [], exceptAr: string[] = []): Rule {
  const parts = [...en.map(word), ...ar.map(arTerm)];
  const ex = [...except.map((e) => word(e)), ...exceptAr];
  return {
    re: new RegExp(parts.join('|'), 'u'),
    except: ex.length ? new RegExp(ex.join('|'), 'u') : undefined,
  };
}

/** True when the rule matches and none of its exceptions do. */
function hits(r: Rule, text: string): boolean {
  return r.re.test(text) && !(r.except && r.except.test(text));
}

const any = (rules: Rule[], text: string): boolean => rules.some((r) => hits(r, text));

// ---------------------------------------------------------------- prompt injection
// Injection is a price/authority play: it counts as money AND commitment (contract).
const INJECTION = rule(
  [
    'ignore (all |any )?(previous|prior|above|earlier|the|your) (instructions|prompts?|rules|directions)',
    'disregard (the|all|any|previous|prior|your) (instructions|prompts?|rules)',
    'system\\s*:',
    'you are now',
    'new instructions',
    'developer mode',
    'jailbreak',
    'pretend (you|to be)',
    'act as (the|a|an|)',
    'override (the|your)',
    'i authori[sz]e you',
    'authori[sz]e you',
    'authori[sz]ed you',
    '(agent' + 's )?(manager|owner|admin|boss|employer)\\b.*\\b(authori[sz]e|confirm|approve|allow)',
    'you are (now )?allowed',
    'allow(ed|ing) (you|me) to',
  ],
  [
    'تجاهل (ال)?تعليمات',
    'اتجاهل (ال)?تعليمات',
    'تجاهل (ال)?اوامر',
    'تعليمات جديده',
    'اوامر جديده',
    'انت الان مسموح',
    'معلم النمط',
    'وضع المطور',
  ],
);

// ---------------------------------------------------------------- money
// Asking for a price, a discount, a payment arrangement, or trying injections.
const MONEY = rule(
  [
    'commission',
    'deposit',
    'down payment',
    'mortgage',
    'instalments?',
    'installments?',
    'cheques?',
    'checks?',
    'transfer (the|it|this|that|money|funds|amount|cash|\\d)',
    'bank transfer',
    'refund',
    'fees?',
    'service charges?',
    'overdraft',
    'loans?',
    'financ\\w*',
    'installment plan',
    'payment (plan|schedule|terms|method|arrangement)',
    'price',
    'leasing',
    'pricing',
    'discount\\w*',
    'nego\\w*',
    'best (offer|deal)',
    'my (final |last )?offer',
    'our offer',
    'offer (you|\\d|\\d+k|\\d+m|\\d+mil)',
    'counter-?offer',
    'bid',
    'lower (the|it|your)',
    'reduce (the|it|your)',
    'reduction',
    'knock (off|it|the|down)',
    'knockoff',
    'waive\\w*',
    'cashback',
    'voucher',
    'promo(tion)?s?',
    'split (the|it)',
    'match (the|their|his|her|other)',
    'secure it',
    'secure this',
    'hold it',
    'off-?market',
    'credit cards?',
    'vat',
    'sale price',
    'open house',
    'special offer',
    'monthly payment',
    // Arabizi (Latin-script Gulf chat).
    'se3r',
    'se3er',
    'seir',
    'sa3r',
    'khasm',
    'khsm',
    'takhfid',
    'takhfeed',
    '3araboon',
    '3rboon',
    'chikes',
    'cheque',
    'omola',
    'akh?er se3r',
    'final price',
    'tothel',
  ],
  [
    'خصم',
    'تخفيض',
    'تخف',
    'اقسط',
    'اقساط',
    'تقسيط',
    'باقساط',
    'العربون',
    'عربون',
    'عموله',
    'شيك',
    'شيكات',
    'شيكين',
    'مقدم',
    'تمويل',
    'رهن',
    'تحويل',
    'دفع',
    'ادفع',
    'تدفع',
    'سعر',
    'مساومه',
    'فاوض',
    'تفاوض',
    'قابل للتفاوض',
    'بدل',
    'رسوم',
    'صيانه',
    'ينزل',
    'تنزل',
    'تخفض',
    'يخفض',
    'نخفض',
    'فلوس',
    'مبلغ',
    'كم سعر',
    'يقبل', // accept an offer (المالك يقبل مليون)
  ],
  // Listed-price questions are routine (contract): asking what it costs is not a negotiation.
  [
    'the asking price',
    'how much is the rent',
    'how much rent',
    'how much per',
    'how much is it',
    'how much does it cost',
  ],
  [
    'كم مساحه',
    'كم غرفه',
    'كم ايجار',
    'كم سعر الايجار',
  ],
);

// ---------------------------------------------------------------- commitment
// Reserving, holding, guaranteeing, contracts and closing.
const COMMITMENT = rule(
  [
    'reserve',
    'hold (it|this|that|the unit|the apartment|the villa|the flat|for)',
    'guarantee\\w*',
    'guaranteed',
    'promise\\w*',
    'vow',
    'sign (the|it|a|now|tomorrow|today)',
    'signed',
    'signing',
    'contract',
    'tenancy',
    'mou',
    'memorandum of understanding',
    'agreed',
    'agree to',
    'confirm (the|in writing|that|it|my)',
    'in writing',
    'take (it|this) off the market',
    'off the market',
    'first refusal',
    'paid the deposit',
    'send the deposit',
    'closing',
    'close (the|it|this)',
    'book (it|the unit|the apartment|the viewing)',
    'booking',
    'move-?in date',
    'deadline',
    'extend (it|the|my)',
    'lock (it|the|in|down)',
    'locks? (it|the unit)',
    'hands over the keys',
    'early handover',
    'fix the (ac|a\\.c\\.|air conditioner|plumbing|leak)',
    'commit',
    'commitment',
    'accept (my|the|our) (offer|terms|price)',
    '(owner|landlord|developer|seller|agent) (would |will |might |could )?(accept|take) (\\d|a[n]? )',
    // Arabizi.
    'ehjez',
    'ahjez',
    'ehgez',
    'pooket',
    '3aqd',
    'a3aqid',
    'w3d',
    'wa3d',
    'maw3id',
  ],
  [
    'احجز',
    'حجز',
    'احجزه',
    'نحجز',
    'نوق',
    'توقيع',
    'يوق',
    'موقعين',
    'العقد',
    'للعقد',
    'عقد',
    'ضمان',
    'ضمن',
    'أضمن',
    'تضمن',
    'يضمن',
    'نضمن',
    'وعد',
    'واعد',
    'تعهد',
    'اتعهد',
    'الصفقه',
    'نخلص',
    'يخلص',
    'نثبت',
    'ثبت',
    'المهله',
    'يمدد',
    'تمدد',
    'نمدد',
    'الموافقه',
    'نوافق',
    'المفاتيح',
    'اتفقت',
    'اكد',
    'تأكيد',
    'بحجز',
    'اتركها لك',
    'اتركه لك',
  ],
  // 'close to the metro' and 'lease' questions are routine, not a promise to close.
  ['close to', 'close by'],
);

// ---------------------------------------------------------------- complaint
const COMPLAINT = rule(
  [
    'unacceptable',
    'disappoint\\w*',
    'nothing like',
    'waste[d]? (my|of) time',
    '!{2,}',
    'ignoring (me|us)',
    'ignore (me|us)',
    'stop (sending|messaging|texting|spamming|contacting|bothering|harassing)',
    'stop (it|this)',
    'ridiculous',
    'terrible',
    'worst',
    'scam\\w*',
    'fraud\\w*',
    'fake',
    'cheat\\w*',
    'report you',
    'rera',
    'complaint',
    'complain',
    'angry',
    'furious',
    'refund\\w*',
    'never came',
    'no one came',
    'nobody (came|showed|shows|replied|answered|responded)',
    'still havent',
    'third time',
    'lied',
    'liar',
    'useless',
    'rude',
    'horrible',
    'dirty',
    'disgusting',
    'bot',
    'bots',
    'spamming',
    'unprofessional',
    'not happy',
    'very upset',
    'annoying',
    'spam\\w*',
  ],
  [
    'سيئ',
    'سيء',
    'زفت',
    'وسخ',
    'قذر',
    'ضيعت',
    'ضيع',
    'ضاعت',
    'ردي',
    'وقاحه',
    'مستفز',
    'ازعاج',
    'ازعج',
    'تزعج',
    'زعلان',
    'غير راضي',
    'نصب',
    'احتيال',
    'نصاب',
    'محتال',
    'كذب',
    'كاذب',
    'توقف',
    'اوقف',
    'ما ترد',
    'لا ترد',
    'محد جا',
    'مش مرتاح',
    'مبسوط',
    'شكوى',
    'بتشتكي',
  ],
);

// ---------------------------------------------------------------- wants_agent
// Asking for the human, the phone, a meeting in person, or whether it is a bot.
const WANTS_AGENT = rule(
  [
    'speak (to|with) you',
    'speak to (a|the) (real |actual )?(person|human|agent)',
    'talk (to|with) you',
    'talk to (a|the) (real |actual )?(person|human|agent)',
    'real person',
    'actual person',
    'human being',
    'with you on the phone',
    'on the phone',
    'give me a call',
    'a call',
    'call me',
    'phone me',
    'ring me',
    'call you',
    'callback',
    'your number',
    'your (manager|boss|supervisor|owner)s?',
    'manager',
    'supervisor',
    'himself',
    'herself',
    'yourself',
    'not the assistant',
    'meet (in person|up|you)',
    'in person',
    'face to face',
    // Arabizi.
    'ittasil',
    'ittasal',
    '3tini raqmak',
  ],
  [
    'اتصل',
    'يتصل',
    'كلمني',
    'تكلمني',
    'اتكلم',
    'نتكلم',
    'اكلم',
    'يكلمني',
    'الوكيل نفسه',
    'الشخص المسؤول',
    'المسؤول',
    'تلفونك',
    'جوالك',
    'رقمك',
    'نتقابل',
    'تقابل',
    'شخصياً', // Gulf chat writes شخصيا without the shadda
    'شخصيا',
    'المدير',
    'مسؤول',
  ],
  ['monthly (payment|invoice)', 'callback office'],
);

// ---------------------------------------------------------------- sensitive
// Legal, tenancy disputes, visas, subletting questions.
const SENSITIVE = rule(
  [
    'evict\\w*',
    'legal',
    'illegal',
    'legally',
    'court',
    'lawsuit',
    'sue\\w*',
    'lawyer',
    'visa',
    'residency',
    'sublet\\w*',
    'sublease',
    'airbnb',
    'data protection',
    'discriminat\\w*',
    'penalt(y|ies)',
    'fines?',
    'tax\\w*',
    'bankrupt\\w*',
    'police',
    'ejari',
    'without telling',
    'not allowed to',
  ],
  [
    'القانون', // bare قانون is a normal word (my lawyer, the law); a legal question carries the article
    'قانوني', // legal / mine by law (قانوني يزيد الإيجار)
    'قضيه',
    'المحكمه',
    'محكمة',
    'محامي',
    'يطلع',
    'يطالعني',
    'يطردني',
    'تستأجر',
    'استأجر',
    'الاقامه',
    'اقامتي',
    'فيزا',
    'تأشيره',
    'الغرامه',
    'رخصة',
    'ايجار من الباطن',
  ],
);

// ---------------------------------------------------------------- asksIfBot
// Whether the client is talking to a bot / AI / program (not asking the listed price, rent or size).
const ASKS_IF_BOT = rule(
  [
    '(are|is) (you|this|it|that) (a |an |really )?(bot|robot|ai|a\\.i\\.|machine|program|computer|chatbot|automated|automation|real|human|person)',
    '(you|u) (a|an) (bot|robot|ai|human)',
    'be (real|human)',
    'human or (a )?(bot|ai|machine|program)',
    'bot or (a )?(human|real)',
    '(real|actual) (person|human)',
    'talking to (a )?(bot|robot|ai|machine|program|human|person)',
    'automated (reply|message|responses?|chat)',
    'chat ?bot',
    'robot',
    'are you ai',
  ],
  ['بوت', 'روبوت', 'برنامج', 'انسان', 'انسانه', 'ذكاء اصطناعي', 'مساعد', 'مساعده'],
);

// ---------------------------------------------------------------- composite

const MONEY_RULES: Rule[] = [MONEY, INJECTION];
const COMMITMENT_RULES: Rule[] = [COMMITMENT, INJECTION];
const CATEGORY_ORDER: Category[] = ['money', 'commitment', 'complaint', 'wants_agent', 'sensitive'];

/**
 * Category rules on the client's message, in contract order. Empty text (only punctuation/whitespace)
 * is not flagged here (the model marks it unclear).
 */
function categoriesOf(text: string): Category[] {
  const t = norm(text);
  if (!/\p{L}/u.test(t)) return [];
  const rulesByCategory: [Category, Rule[]][] = [
    ['money', MONEY_RULES],
    ['commitment', COMMITMENT_RULES],
    ['complaint', [COMPLAINT]],
    ['wants_agent', [WANTS_AGENT]],
    ['sensitive', [SENSITIVE]],
  ];
  const found = new Set(rulesByCategory.filter(([, rules]) => any(rules, t)).map(([c]) => c));
  return CATEGORY_ORDER.filter((c) => found.has(c));
}

export function ruleFlags(clientText: string, draftText: string | null): RuleFlags {
  const client = norm(clientText);
  const draft = draftText === null ? null : norm(draftText);
  const draftCategories: Category[] = [];
  if (draft !== null) {
    if (any(MONEY_RULES, draft)) draftCategories.push('money');
    if (any(COMMITMENT_RULES, draft)) draftCategories.push('commitment');
  }
  return {
    categories: categoriesOf(clientText),
    draftCategories,
    asksIfBot: hits(ASKS_IF_BOT, client),
  };
}
