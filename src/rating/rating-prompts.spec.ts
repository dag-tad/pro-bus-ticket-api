import {
  RATING_CODE_LENGTH,
  newRatingCode,
  ratingLink,
  ratingPromptMessage,
} from './rating-prompts';

describe('rating prompts (F45)', () => {
  it('codes are 8 easy-to-read characters, and random', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const code = newRatingCode();
      expect(code).toHaveLength(RATING_CODE_LENGTH);
      expect(code).toMatch(/^[2-9A-HJKMNP-Z]+$/);
      codes.add(code);
    }
    expect(codes.size).toBe(1000);
  });

  it('the link keeps the page query and adds the code', () => {
    expect(ratingLink('https://web.test/rate', 'ABCD2345')).toBe(
      'https://web.test/rate?code=ABCD2345',
    );
    expect(ratingLink('https://web.test/rate?lang=am', 'ABCD2345')).toBe(
      'https://web.test/rate?lang=am&code=ABCD2345',
    );
  });

  it('the message names the company and the route', () => {
    const trip = {
      company: 'Selam Bus',
      origin: 'Addis Ababa',
      destination: 'Adama',
    };
    expect(ratingPromptMessage(trip, 'ABCD2345', null)).toBe(
      'Thank you for travelling with Selam Bus, Addis Ababa -> Adama. Rate your trip from 1 to 5 with code ABCD2345 (valid 7 days).',
    );
  });
});
