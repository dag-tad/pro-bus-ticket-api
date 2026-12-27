import {
  starPayDescription,
  starPayItemName,
  starPayPhone,
} from './starpay.client';

// StarPay's order rules, as its sandbox answered on 2026-12-27 (400 GEN_019).
describe('StarPay order text', () => {
  it("description: only letters, numbers, spaces and / - & . , ' ( )", () => {
    expect(starPayDescription('Addis Ababa -> Adama')).toBe(
      'Addis Ababa to Adama',
    );
    expect(starPayDescription('Bahir Dar = Gondar! #1')).toBe(
      'Bahir Dar Gondar 1',
    );
    expect(starPayDescription("Debre Birhan (O'Neil) / A&B, 2.")).toBe(
      "Debre Birhan (O'Neil) / A&B, 2.",
    );
    expect(starPayDescription('አዲስ አበባ -> ሐዋሳ')).toBe('አዲስ አበባ to ሐዋሳ');
    expect(starPayDescription(' a ;; b ')).toBe('a b');
  });

  it('item names: no < or >', () => {
    expect(starPayItemName('Hana - Addis Ababa -> Adama')).toBe(
      'Hana - Addis Ababa to Adama',
    );
    expect(starPayItemName('<b>Seat</b> 4')).toBe('b Seat /b 4');
    expect(starPayItemName('Hana = seat 4')).toBe('Hana = seat 4');
  });

  it('phone: the stored 09… form is sent as +2519…', () => {
    expect(starPayPhone('0911223344')).toBe('+251911223344');
    expect(starPayPhone('0711223344')).toBe('+251711223344');
    expect(starPayPhone('+251911223344')).toBe('+251911223344');
    expect(starPayPhone(' 0911223344 ')).toBe('+251911223344');
  });
});
