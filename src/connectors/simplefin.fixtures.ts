// SimpleFIN /accounts responses (v1 shape) for fixture-based unit + DB-round-trip tests. Institutions
// and amounts are invented; nothing here is anyone's real data.
//
// ACCOUNTS_FIXTURE: two accounts (one with org.name, available-balance, and three transactions; one bare savings
// account with no transactions). Decimals are STRINGS (exact precision); times are epoch SECONDS.
//
// Covers the assertions in the spec: institution_name from org.name, an exact decimal balance
// ("114545.51"), a paycheck (+) and a spend (-) for sign preservation, a posted=0 txn that must
// fall back to transacted_at, and an account with no available-balance (-> null).

export const ACCOUNTS_FIXTURE = {
  errors: [],
  accounts: [
    {
      org: {
        domain: "mybank.example",
        name: "My Bank",
        "sfin-url": "https://beta-bridge.simplefin.org/simplefin",
      },
      id: "ACT-checking-001",
      name: "Everyday Checking",
      currency: "USD",
      balance: "114545.51",
      "available-balance": "114000.00",
      "balance-date": 1735689600, // 2025-01-01T00:00:00Z
      transactions: [
        {
          id: "TXN-paycheck-001",
          posted: 1735603200, // 2024-12-31
          transacted_at: 1735603200,
          amount: "1960.00", // money IN (positive)
          description: "ACME PAYROLL DIRECT DEP",
          payee: "ACME Corp",
          memo: "Salary",
        },
        {
          id: "TXN-coffee-002",
          posted: 1735612345,
          transacted_at: 1735612000,
          amount: "-20.00", // money OUT (negative)
          description: "BLUE BOTTLE COFFEE",
          payee: "Blue Bottle",
          memo: "",
        },
        {
          id: "TXN-postedzero-003",
          posted: 0, // not yet posted -> must fall back to transacted_at
          transacted_at: 1735500000,
          amount: "-5.50",
          description: "CORNER STORE",
          payee: "Corner Store",
        },
      ],
      holdings: [],
      extra: { "account-open-date": 1600000000 },
    },
    {
      org: { name: "Demo Credit Union" },
      id: "ACT-savings-002",
      name: "Rainy Day Savings",
      currency: "USD",
      balance: "5000.25",
      // no available-balance -> available_balance must be null
      "balance-date": 1735689600,
      transactions: [],
    },
  ],
} as const;

// ── Holdings, in the shape a real bridge sends them (invented institutions and amounts) ──────────
//
// What a hand-written fixture tends to miss, all present here:
//   * `created` on a holding is when the bridge FIRST SAW the position, not the date of its value:
//     most rows carry the one minute the bridge link was created (months before the balance-date),
//     the rest carry the day the position was opened. It never moves between syncs.
//   * the values ARE current: the positions' market_value sums, to the cent, to the account's
//     `balance`, which is dated by `balance-date` — the date the position values share.
//   * a CASH row with EMPTY STRINGS for symbol and currency (not absent keys).
//   * an account with NO `balance-date` at all (the protocol marks it required; real payloads omit it).

/** The minute the bridge link was created — months before the balances below. */
export const LINK_CREATED_EPOCH = 1770044640; // 2026-02-02T15:04:00Z
/** The day one position was opened (an older `created` shape). */
export const POSITION_OPENED_EPOCH = 1757894400; // 2025-09-15T00:00:00Z
/** The brokerage account's balance-date: when its balance (= the sum of its positions) became what it is. */
export const BROKERAGE_BALANCE_DATE_EPOCH = 1782824400; // 2026-06-30T13:00:00Z

export const BROKERAGE_FIXTURE = {
  errors: [] as string[],
  accounts: [
    {
      org: { domain: "brokerage.example", name: "Example Brokerage", "sfin-url": "https://bridge.example/simplefin" },
      id: "ACT-brokerage-101",
      name: "Individual (5521)",
      currency: "USD",
      balance: "12345.67", // = 4200.00 + 8000.50 + 145.17, the three positions below
      "available-balance": "145.17",
      "balance-date": BROKERAGE_BALANCE_DATE_EPOCH,
      transactions: [],
      holdings: [
        {
          id: "HOL-wdgt-101",
          created: LINK_CREATED_EPOCH,
          currency: "USD",
          cost_basis: "0.00",
          description: "WIDGET WORKS INC",
          market_value: "4200.00",
          purchase_price: "150.00",
          shares: "20",
          symbol: "WDGT",
        },
        {
          id: "HOL-gizm-102",
          created: POSITION_OPENED_EPOCH,
          currency: "USD",
          cost_basis: "6100.00",
          description: "GIZMO TOTAL MARKET INDEX FUND",
          market_value: "8000.50",
          purchase_price: "171.83",
          shares: "35.5",
          symbol: "GIZM",
        },
        {
          id: "HOL-cash-103",
          created: LINK_CREATED_EPOCH,
          currency: "",
          cost_basis: "0.00",
          description: "CASH",
          market_value: "145.17",
          purchase_price: "1.00",
          shares: "145.17",
          symbol: "",
        },
      ],
    },
    {
      org: { domain: "retire.example", name: "Example Retirement Co", "sfin-url": "https://bridge.example/simplefin" },
      id: "ACT-retire-201",
      name: "Retirement Plan",
      currency: "USD",
      balance: "1000.00",
      // no balance-date at all
      transactions: [],
      holdings: [
        {
          id: "HOL-fund-201",
          created: LINK_CREATED_EPOCH,
          currency: "USD",
          cost_basis: "0.00",
          description: "TARGET DATE FUND",
          market_value: "1000.00",
          purchase_price: "10.00",
          shares: "100",
          symbol: "TDFX",
        },
      ],
    },
  ],
};
