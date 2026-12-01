import type { MonthReviewFacts, MonthReviewWriteUp } from '@money-plant/core';
import type { ChatMessage, Model } from '../ollama';

export type MonthReviewResult = MonthReviewWriteUp;
type ReviewCause = MonthReviewWriteUp['causes'][number];

const MAX_SUMMARY = 700;
const MAX_CAUSE = 300;
/** Decision 0044: the sections around the summary. */
const MAX_HABITS = 6;
const MAX_HABIT_TITLE = 60;
const MAX_ITEM = 320;
const MAX_LIST = 3;
/** A figure in the text may be rounded by this much and still count as one from the facts. */
const ROUNDING = 0.02;

const SYSTEM = `You write a detailed month review for a personal finance app used in India.
You get the month's facts as JSON. Amounts are whole rupees. "habits" holds numbers the app already worked out about how the user spent: use them, never work out new ones.
Write:
- "summary": 3 or 4 plain sentences on how the month went: spending against the budget and income, how much was kept, and the two or three things that stand out. Speak to the user as "you".
- "habits": 3 to 6 insights about the user's spending habits, each with a short "title" (a few words, like "Weekends cost double") and a "text" of 1 or 2 sentences backed by figures from "habits", "vsUsual" or "overspends": weekends against weekdays, small payments, late-night spending, how much went in the first half of the month, no-spend days, the busiest day, the places that took the most, and categories well above or below their usual. Skip a habit the facts don't support (for example 0 late-night payments).
- "wentWell": 1 to 3 sentences on what went well (under budget, below usual, no-spend days, money kept). Empty if nothing did.
- "tryNext": 1 to 3 practical, specific ideas for next month that follow from the habits, each one sentence. Only about spending and budgets.
- "causes": for each category in "overspends", one sentence on why it went over, naming the payees or entries behind it, and the IDs of the "largest" entries you mention in "transactionIds".
Rules: use only figures from the facts, written as ₹ with Indian digit grouping (₹12,500) or as the given percent (16%). Don't add, subtract, multiply or invent any figure; "weekendTimes" may be written as "2.1 times". Don't give investment, loan or tax advice. No greetings, no emoji.`;

export function parseFacts(payload: unknown): MonthReviewFacts {
  const facts = payload as Partial<MonthReviewFacts> | null;
  if (!facts || typeof facts.month !== 'string' || typeof facts.spent !== 'number' || !Array.isArray(facts.overspends) || !Array.isArray(facts.biggest)) {
    throw new Error('bad payload');
  }
  return facts as MonthReviewFacts;
}

export function reviewPrompt(facts: MonthReviewFacts): { messages: ChatMessage[]; schema: object } {
  return {
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: JSON.stringify(facts) },
    ],
    schema: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        habits: {
          type: 'array',
          items: { type: 'object', properties: { title: { type: 'string' }, text: { type: 'string' } }, required: ['title', 'text'] },
        },
        wentWell: { type: 'array', items: { type: 'string' } },
        tryNext: { type: 'array', items: { type: 'string' } },
        causes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string' },
              text: { type: 'string' },
              transactionIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['category', 'text', 'transactionIds'],
          },
        },
      },
      required: ['summary', 'habits', 'wentWell', 'tryNext', 'causes'],
    },
  };
}

/** Every rupee figure in the facts: the only ones the write-up may quote. */
export function factFigures(facts: MonthReviewFacts): number[] {
  const figures: number[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === 'number' && key !== 'count') figures.push(Math.abs(value));
    else if (Array.isArray(value)) for (const item of value) walk(item, key);
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(facts, '');
  return figures;
}

/** Every percent in the facts: the only ones the write-up may quote. */
export function factPercents(facts: MonthReviewFacts): number[] {
  const percents: number[] = [];
  const walk = (value: unknown, key: string) => {
    if (typeof value === 'number' && /percent$/i.test(key)) percents.push(Math.abs(value));
    else if (Array.isArray(value)) for (const item of value) walk(item, key);
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(facts, '');
  return percents;
}

/** Percent figures in a text ("16%", "16 per cent"). */
export function quotedPercents(text: string): number[] {
  return [...text.matchAll(/(\d+(?:\.\d+)?)\s?(?:%|per ?cent\b)/gi)].map((m) => Number(m[1]));
}

/** ₹ or Rs figures in a text, as numbers (₹1.2 lakh and ₹12k included). */
export function quotedFigures(text: string): number[] {
  const figures: number[] = [];
  for (const match of text.matchAll(/(?:₹|\brs\.?|\binr)\s?(\d[\d,]*(?:\.\d+)?)\s*(k\b|lakhs?\b|l\b)?/gi)) {
    const value = Number(match[1]!.replace(/,/g, ''));
    const unit = match[2]?.toLowerCase();
    figures.push(unit === 'k' ? value * 1000 : unit ? value * 100_000 : value);
  }
  return figures;
}

const known = (figure: number, figures: readonly number[]) => figures.some((f) => Math.abs(figure - f) <= Math.max(1, Math.abs(f) * ROUNDING));

/**
 * The checks in decision 0012: a summary that quotes a figure not in the facts
 * fails the job (it is retried once), and a cause that does, or that names a
 * category or transaction ID not in the facts, is dropped.
 */
export function checkReview(answer: unknown, facts: MonthReviewFacts): MonthReviewResult {
  const raw = answer as { summary?: unknown; causes?: unknown; habits?: unknown; wentWell?: unknown; tryNext?: unknown } | null;
  const summary = typeof raw?.summary === 'string' ? raw.summary.trim() : '';
  if (summary.length === 0) throw new Error('The model answer had no summary');
  if (summary.length > MAX_SUMMARY) throw new Error('The summary was too long');
  const figures = factFigures(facts);
  const percents = factPercents(facts);
  // Decision 0044: a percent may be off by one point from rounding.
  const fits = (text: string) => quotedFigures(text).every((f) => known(f, figures)) && quotedPercents(text).every((p) => percents.some((q) => Math.abs(p - q) <= 1));
  if (!fits(summary)) throw new Error('The summary quoted a figure not in the facts');

  const causes: ReviewCause[] = [];
  for (const item of Array.isArray(raw?.causes) ? raw.causes : []) {
    const cause = item as Partial<ReviewCause>;
    const overspend = facts.overspends.find((o) => o.category === cause.category);
    const text = typeof cause.text === 'string' ? cause.text.trim() : '';
    if (!overspend || text.length === 0 || text.length > MAX_CAUSE) continue;
    if (causes.some((c) => c.category === overspend.category)) continue;
    const ids = Array.isArray(cause.transactionIds) ? cause.transactionIds : [];
    if (!ids.every((id) => overspend.largest.some((entry) => entry.id === id))) continue;
    if (!fits(text)) continue;
    causes.push({ category: overspend.category, text, transactionIds: [...new Set(ids as string[])] });
  }

  // Decision 0044: a section item that quotes a figure not in the facts is dropped, the rest kept.
  const habits: { title: string; text: string }[] = [];
  for (const item of Array.isArray(raw?.habits) ? raw.habits : []) {
    const h = item as { title?: unknown; text?: unknown } | null;
    const title = typeof h?.title === 'string' ? h.title.trim() : '';
    const text = typeof h?.text === 'string' ? h.text.trim() : '';
    if (!title || !text || title.length > MAX_HABIT_TITLE || text.length > MAX_ITEM || !fits(title) || !fits(text)) continue;
    if (habits.length < MAX_HABITS) habits.push({ title, text });
  }
  const list = (value: unknown) =>
    (Array.isArray(value) ? value : [])
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter((v) => v.length > 0 && v.length <= MAX_ITEM && fits(v))
      .slice(0, MAX_LIST);
  return { summary, causes, habits, wentWell: list(raw?.wentWell), tryNext: list(raw?.tryNext) };
}

export async function runMonthReview(model: Model, payload: unknown): Promise<MonthReviewResult> {
  const facts = parseFacts(payload);
  const { messages, schema } = reviewPrompt(facts);
  return checkReview(await model.json(messages, schema), facts);
}
