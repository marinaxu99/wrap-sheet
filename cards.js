// Card labels are written one way: card name + first four digits, e.g. "현대카드 4448".
const ISSUERS = [
  [/현대|hyundai/i, '현대카드'], [/삼성|samsung/i, '삼성카드'], [/신한|shinhan/i, '신한카드'], [/국민|\bKB/i, 'KB국민카드'],
  [/롯데|lotte/i, '롯데카드'], [/하나/, '하나카드'], [/우리/, '우리카드'], [/비씨|\bBC/i, 'BC카드'], [/농협|\bNH/i, 'NH농협카드']
];
export const issuerOf = text => ISSUERS.find(([re]) => re.test(text || ''))?.[1] || '';

/** First four digits, only when the text clearly starts a card number (6 or more leading digits). */
export function firstFour(text) {
  const m = String(text || '').match(/(?<![\d*])(\d{4})[-\s]?\d{2}/);
  return m ? m[1] : '';
}

const skip = r => r.source === 'hipass' || /하이패스/.test(r.paidBy || '');

/** The card seen most often with its first four digits, under the company name you see most. */
export function mainCard(expenses) {
  const count = list => [...list.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
  const rows = expenses.filter(r => !skip(r)).map(r => ({ issuer: issuerOf(r.paidBy), first: r.cardFirst || firstFour(r.paidBy) }));
  const first = count(rows.map(r => r.first).filter(Boolean));
  if (!first) return null;
  const issuer = count(rows.filter(r => r.first === first).map(r => r.issuer).filter(Boolean)) || count(rows.map(r => r.issuer).filter(Boolean));
  return { issuer, first };
}

/** The tidy label for one line. Lines that can't be worked out keep what they had. */
export function cardLabel(r, main) {
  const label = String(r.paidBy || '').trim();
  if (skip(r) || r.cardTyped) return label;
  const issuer = issuerOf(label), own = r.cardFirst || firstFour(label);
  if (own) {
    const name = issuer || (main?.first === own ? main.issuer : '');
    return name ? `${name} ${own}` : label;
  }
  if (!issuer) return label;
  if (main?.issuer === issuer) return `${issuer} ${main.first}`;
  return `${issuer} ${label.match(/\d[\d*]*\s*$/)?.[0] || ''}`.trim();
}
