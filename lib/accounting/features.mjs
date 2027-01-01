// Features for the anomaly scorer, computed from the vouchers alone. Shared by the training script
// and by the audit workflow so the numbers a CA sees are the numbers the model was trained on.

export const FEATURES = [
  'log_ratio_median',   // log of the amount against the ledger's own median
  'robust_z',           // distance from the ledger median in median-absolute-deviations
  'round_fifty_thousand',
  'weekend',
  'just_under_lakh',
  'rare_pairing',       // this party has never been posted to this ledger before
  'repeat_amount',      // same party, same amount, inside a week
  'credit_in_expense',
  'odd_posting_day',    // a day of the month this ledger does not normally use
  'ledger_share',       // share of the ledger's own annual value
];

export const FEATURE_LABELS = {
  log_ratio_median: 'amount against the ledger median',
  robust_z: 'distance from the ledger median (MAD)',
  round_fifty_thousand: 'round sum of 50,000 or more',
  weekend: 'posted on a weekend',
  just_under_lakh: 'just under the 1,00,000 approval line',
  rare_pairing: 'party never otherwise posted to this ledger',
  repeat_amount: 'same party and amount twice inside a week',
  credit_in_expense: 'credit sitting in an expense ledger',
  odd_posting_day: 'posted on a day this ledger does not use',
  ledger_share: 'unusually large share of the ledger',
};

const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const mad = xs => { const m = median(xs); return median(xs.map(x => Math.abs(x - m))) || 1; };
const dayOf = d => new Date(`${d}T00:00:00Z`).getUTCDay();
const dayNum = d => Number(d.slice(8, 10));

// Builds one feature row per expense voucher, plus the context used to explain a flag.
export function expenseFeatures(vouchers) {
  const expenses = vouchers.filter(v => v.type === 'expense');
  const byLedger = new Map();
  for (const v of expenses) {
    const l = byLedger.get(v.ledger) || [];
    l.push(v.total);
    byLedger.set(v.ledger, l);
  }
  const stats = new Map();
  for (const [ledger, amounts] of byLedger) {
    const m = median(amounts);
    stats.set(ledger, { median: m, mad: mad(amounts), total: amounts.reduce((a, b) => a + Math.abs(b), 0) || 1, n: amounts.length });
  }
  const pairCount = new Map();
  const dayUse = new Map();
  for (const v of expenses) {
    if (v.party) {
      const k = `${v.party}|${v.ledger}`;
      pairCount.set(k, (pairCount.get(k) || 0) + 1);
    }
    const dk = v.ledger;
    const map = dayUse.get(dk) || new Map();
    const d = dayNum(v.date);
    map.set(d, (map.get(d) || 0) + 1);
    dayUse.set(dk, map);
  }
  const usualDays = new Map();
  for (const [ledger, map] of dayUse) {
    const top = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d);
    usualDays.set(ledger, new Set(top));
  }

  return expenses.map(v => {
    const st = stats.get(v.ledger);
    const amount = v.total;
    const abs = Math.abs(amount);
    const ratio = st.median > 0 ? abs / st.median : 1;
    const repeat = v.party
      ? expenses.some(o => o !== v && o.party === v.party && o.total === v.total
          && Math.abs((Date.parse(o.date) - Date.parse(v.date)) / 86400000) <= 7)
      : false;
    const values = {
      log_ratio_median: Math.log(Math.max(ratio, 0.01)),
      robust_z: Math.max(-20, Math.min(20, (abs - st.median) / (1.4826 * st.mad))),
      round_fifty_thousand: abs >= 100000 && abs % 50000 === 0 ? 1 : 0,
      weekend: [0, 6].includes(dayOf(v.date)) ? 1 : 0,
      just_under_lakh: abs >= 95000 && abs < 100000 ? 1 : 0,
      rare_pairing: v.party && (pairCount.get(`${v.party}|${v.ledger}`) || 0) === 1 ? 1 : 0,
      repeat_amount: repeat ? 1 : 0,
      credit_in_expense: amount < 0 ? 1 : 0,
      odd_posting_day: usualDays.get(v.ledger)?.has(dayNum(v.date)) ? 0 : 1,
      ledger_share: Math.min(1, abs / st.total),
    };
    return { voucher: v, values };
  });
}
