jest.mock('../../../src/database/connection', () => ({
  query: jest.fn(),
}));

const { query } = require('../../../src/database/connection');
const {
  parseFYLabel,
  getFYForDate,
  resolveFYRange,
  toDrCrSigned,
} = require('../../../src/utils/financialYear');
const { buildTrialBalance } = require('../../../src/utils/trialBalance');

describe('Financial Year Helpers & Trial Balance Carry-Forward', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('parseFYLabel parses valid Indian FY labels and rejects invalid ones', () => {
    expect(parseFYLabel('2025-26')).toEqual({
      label: '2025-26',
      startYear: 2025,
      endYear: 2026,
      startDate: '2025-04-01',
      endDate: '2026-03-31',
    });
    expect(parseFYLabel('2025-27')).toBeNull();
    expect(parseFYLabel('invalid')).toBeNull();
  });

  test('getFYForDate resolves April–March Indian Financial Years', () => {
    expect(getFYForDate('2025-04-01').label).toBe('2025-26');
    expect(getFYForDate('2026-03-31').label).toBe('2025-26');
    expect(getFYForDate('2026-04-01').label).toBe('2026-27');
  });

  test('resolveFYRange resolves explicit FY bounds cleanly', () => {
    const res = resolveFYRange({ fy: '2024-25' });
    expect(res).toEqual({
      fyLabel: '2024-25',
      fyStart: '2024-04-01',
      fyEnd: '2025-03-31',
      fromDate: '2024-04-01',
      toDate: '2025-03-31',
    });
  });

  test('toDrCrSigned converts Dr positive and Cr negative', () => {
    expect(toDrCrSigned(5000, 'Dr')).toBe(5000);
    expect(toDrCrSigned(5000, 'Cr')).toBe(-5000);
    expect(toDrCrSigned(0, 'Cr')).toBe(0);
  });

  test('buildTrialBalance resets P&L ledgers on 1 April and carries prior net into Brought Forward P&L', async () => {
    // 1) ledgers query inside ledgerActivityAndBalances
    // 2) bankEntryRows pre_fy (< 2025-04-01)
    // 3) bankEntryRows period (2025-04-01..2026-03-31)
    // 4) bankCashGroups
    query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1, name: 'Owner Capital', group_id: 1, group_name: 'Capital Account',
            nature: 'capital', report: 'bs', is_direct: 0, sort_order: 1,
            opening_balance: 100000, opening_balance_side: 'Cr', opening_balance_date: null,
            pre_fy_debit: 0, pre_fy_credit: 0, fy_pre_from_debit: 0, fy_pre_from_credit: 0,
            period_debit: 0, period_credit: 0,
          },
          {
            id: 2, name: 'Office Rent', group_id: 2, group_name: 'Indirect Expenses',
            nature: 'expense', report: 'pl', is_direct: 0, sort_order: 2,
            opening_balance: 0, opening_balance_side: 'Dr', opening_balance_date: null,
            pre_fy_debit: 20000, pre_fy_credit: 0, fy_pre_from_debit: 0, fy_pre_from_credit: 0,
            period_debit: 15000, period_credit: 0,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 10, account_name: 'HDFC Main', account_type: 'bank',
            initial_ob: 100000, pre_debit: 0, pre_credit: 20000,
            period_debit: 0, period_credit: 15000,
          },
        ],
      });

    const tb = await buildTrialBalance({ fy: '2025-26' }, 1);
    expect(tb.financial_year).toBe('2025-26');
    expect(tb.is_balanced).toBe(true);
    expect(tb.grand_total_opening_debit).toBe(tb.grand_total_opening_credit);
    expect(tb.grand_total_debit).toBe(tb.grand_total_credit);

    // Prior-FY 20k Rent moved into P&L Opening B/F, so Office Rent starts at 0 Opening
    const expenseGroup = tb.groups.find((g) => g.name === 'Indirect Expenses');
    expect(expenseGroup.items[0].opening_debit).toBe(0);
    expect(expenseGroup.items[0].period_debit).toBe(15000);
    expect(expenseGroup.items[0].debit).toBe(15000);

    const bfGroup = tb.groups.find((g) => g.key === 'profit_and_loss_bf');
    expect(bfGroup.opening_debit).toBe(20000);
  });
});
