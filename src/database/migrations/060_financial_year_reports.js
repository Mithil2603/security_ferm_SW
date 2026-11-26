/**
 * Migration 060: Financial Year management & Opening Balances support.
 *
 * Adds:
 *   1. `financial_years` table per company (start_date, end_date, is_active, is_closed)
 *   2. `opening_balance`, `opening_balance_side`, `opening_balance_date` columns on
 *      `ledgers`, `clients`, and `vendors` (bank_accounts already has opening_balance).
 *
 * Uses idempotent existence checks against information_schema so re-running or
 * applying on partially migrated databases never fails.
 */

async function tableExists(conn, table) {
  const [rows] = await conn.execute(
    `SELECT 1 FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table]
  );
  return rows.length > 0;
}

async function columnExists(conn, table, column) {
  const [rows] = await conn.execute(
    `SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  return rows.length > 0;
}

async function addColumnIfMissing(conn, table, column, definition) {
  if (!(await tableExists(conn, table))) return;
  if (await columnExists(conn, table, column)) return;
  await conn.execute(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
}

async function up(conn) {
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS financial_years (
      id INT AUTO_INCREMENT PRIMARY KEY,
      company_id INT NOT NULL,
      label VARCHAR(20) NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      is_active TINYINT(1) DEFAULT 0,
      is_closed TINYINT(1) DEFAULT 0,
      closed_at DATETIME NULL,
      closed_by INT NULL,
      notes TEXT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_company_fy (company_id, label),
      INDEX idx_fy_company_dates (company_id, start_date, end_date)
    )
  `);

  await addColumnIfMissing(conn, 'ledgers', 'opening_balance', 'DOUBLE NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'ledgers', 'opening_balance_side', 'VARCHAR(2) NULL');
  await addColumnIfMissing(conn, 'ledgers', 'opening_balance_date', 'DATE NULL');

  await addColumnIfMissing(conn, 'clients', 'opening_balance', 'DOUBLE NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'clients', 'opening_balance_side', "VARCHAR(2) NOT NULL DEFAULT 'Dr'");
  await addColumnIfMissing(conn, 'clients', 'opening_balance_date', 'DATE NULL');

  await addColumnIfMissing(conn, 'vendors', 'opening_balance', 'DOUBLE NOT NULL DEFAULT 0');
  await addColumnIfMissing(conn, 'vendors', 'opening_balance_side', "VARCHAR(2) NOT NULL DEFAULT 'Cr'");
  await addColumnIfMissing(conn, 'vendors', 'opening_balance_date', 'DATE NULL');
}

module.exports = { up };
