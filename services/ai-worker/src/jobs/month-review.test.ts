import { describe, expect, it } from 'vitest';
import type { Model } from '../ollama';
import { checkReview, quotedFigures, quotedPercents, runMonthReview } from './month-review';
import { SAMPLE_FACTS } from './month-review-sample';

const good = {
  summary: 'You spent ₹58,400 against ₹95,000 coming in, so you kept ₹36,600. Budgets went ₹4,900 over, mostly on Food.',
  causes: [
    { category: 'Food', text: 'Swiggy took ₹6,100 over 14 orders, and one Meghana Foods bill was ₹2,300.', transactionIds: ['6f1c2b1e-0000-4000-8000-000000000001'] },
    { category: 'Shopping', text: 'An Amazon order of ₹5,499.', transactionIds: ['6f1c2b1e-0000-4000-8000-000000000004'] },
  ],
  habits: [
    { title: 'Weekends cost more', text: 'You spent ₹3,120 a day on weekends against ₹1,450 on weekdays, 2.2 times as much.' },
    { title: 'Small payments add up', text: '41 payments under ₹300 came to ₹6,350, 11% of your spending.' },
  ],
  wentWell: ['You kept 39% of what came in.'],
  tryNext: ['Keep Swiggy orders near your usual Food spend of ₹9,600.'],
};

describe('quotedFigures', () => {
  it('reads ₹ and Rs figures, with k and lakh', () => {
    expect(quotedFigures('₹12,500 and Rs. 300, about ₹1.2 lakh or ₹14k')).toEqual([12_500, 300, 120_000, 14_000]);
  });
});

describe('quotedPercents', () => {
  it('reads percents', () => {
    expect(quotedPercents('11% of it, and 39 per cent kept')).toEqual([11, 39]);
  });
});

describe('checkReview', () => {
  it('keeps an answer that quotes only the facts, rounding allowed', () => {
    expect(checkReview(good, SAMPLE_FACTS)).toEqual(good);
    expect(checkReview({ summary: 'About ₹58k went out.', causes: [] }, SAMPLE_FACTS).summary).toBe('About ₹58k went out.');
  });

  it('drops section items with a made-up figure or percent, keeping the rest', () => {
    const result = checkReview(
      {
        ...good,
        habits: [...good.habits, { title: 'Late nights', text: '₹7,777 went out after 10 pm.' }, { title: 'Half', text: 'Half went in the first half, 50%.' }],
        wentWell: ['You kept 39% of what came in.', 'You kept 45%.'],
        tryNext: [],
      },
      SAMPLE_FACTS,
    );
    expect(result.habits).toEqual(good.habits);
    expect(result.wentWell).toEqual(['You kept 39% of what came in.']);
    expect(result.tryNext).toEqual([]);
  });

  it('fails a summary with a made-up percent', () => {
    expect(() => checkReview({ ...good, summary: 'You kept 80% of your income.' }, SAMPLE_FACTS)).toThrow('figure not in the facts');
  });

  it('fails a summary with a made-up figure, so the job is retried', () => {
    expect(() => checkReview({ ...good, summary: 'You saved ₹40,000.' }, SAMPLE_FACTS)).toThrow('figure not in the facts');
    expect(() => checkReview({ causes: [] }, SAMPLE_FACTS)).toThrow('no summary');
  });

  it('drops causes with an unknown transaction, category or figure', () => {
    const result = checkReview(
      {
        summary: good.summary,
        causes: [
          { category: 'Food', text: 'Swiggy.', transactionIds: ['6f1c2b1e-0000-4000-8000-000000000099'] },
          { category: 'Travel', text: 'Trips.', transactionIds: [] },
          // An ID from another category's entries is not this cause's evidence.
          { category: 'Shopping', text: 'Amazon.', transactionIds: ['6f1c2b1e-0000-4000-8000-000000000001'] },
          { category: 'Shopping', text: 'Amazon took ₹7,777.', transactionIds: [] },
        ],
      },
      SAMPLE_FACTS,
    );
    expect(result.causes).toEqual([]);
    expect(result.habits).toEqual([]);
  });

  it('runs on the model with the facts as JSON', async () => {
    let sent = '';
    const model: Model = {
      json: async (messages) => {
        sent = messages[1]!.content;
        return good;
      },
      installed: async () => [],
    };
    expect(await runMonthReview(model, SAMPLE_FACTS)).toEqual(good);
    expect(JSON.parse(sent).month).toBe('October 2026');
    await expect(runMonthReview(model, { month: 3 })).rejects.toThrow('bad payload');
  });
});
