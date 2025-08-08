// migrate_history.mjs
import { getDB } from "./db.js";

async function main(){
  const db = await getDB();
  await db.exec(`
    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN('stock','crypto')),
      ts INTEGER NOT NULL,       -- seconds since epoch
      price REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_history_symbol_ts ON price_history(symbol, ts);
  `);

  // Optional: backfill one point for current prices if history empty
  const now = Math.floor(Date.now()/1000);
  const have = await db.get(`SELECT 1 FROM price_history LIMIT 1`);
  if (!have) {
    const stocks = await db.all(`SELECT symbol, price FROM stocks`);
    const cryptos = await db.all(`SELECT symbol, price FROM cryptos`);
    for (const s of stocks) {
      await db.run(`INSERT INTO price_history(symbol,type,ts,price) VALUES(?,?,?,?)`,
        [s.symbol, 'stock', now, s.price]);
    }
    for (const c of cryptos) {
      await db.run(`INSERT INTO price_history(symbol,type,ts,price) VALUES(?,?,?,?)`,
        [c.symbol, 'crypto', now, c.price]);
    }
    console.log("Backfilled one history point per asset.");
  }
  await db.close();
  console.log("✅ Migration complete.");
}
main();
