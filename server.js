// server.js
import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import session from "express-session";
import path from "path";
import { fileURLToPath } from "url";
import { getDB } from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Config you can tweak
const CONFIG = {
  STARTING_CASH: 25000,
  STOCK_DELTA_ON_TRADE: 5,
  MIN_PRICE: 1,

  ENABLE_RANDOM_FLUCTUATION: true,
  RANDOM_FLUCTUATION_MS: 60000,
  RANDOM_FLUCTUATION_RANGE: 3, // +/- $3

  ENABLE_WEEKLY_BONUS: true,
  WEEKLY_BONUS_AMOUNT: 1000,
  ENABLE_MONTHLY_BONUS: false,
  MONTHLY_BONUS_AMOUNT: 5000,
};

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: "skums-secret",
  resave: false,
  saveUninitialized: false
}));

// static files
app.use(express.static(path.join(__dirname, "public")));

function nowSec() { return Math.floor(Date.now()/1000); }

async function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: "Not logged in" });
  next();
}

async function isAdmin(db, req) {
  const u = await db.get("SELECT * FROM users WHERE id = ?", [req.session.userId||0]);
  return u && u.is_admin === 1;
}

// ---------- AUTH ----------
app.post("/api/signup", async (req, res) => {
  try {
    const { username, password, avatarUrl } = req.body;
    if (!username || !password) return res.status(400).json({ error: "Missing fields" });
    const db = await getDB();
    const exists = await db.get("SELECT id FROM users WHERE username = ?", [username]);
    if (exists) return res.status(400).json({ error: "Username exists" });
    const hash = bcrypt.hashSync(password, 10);
    const r = await db.run(
      `INSERT INTO users(username,password_hash,avatar_url,balance)
       VALUES(?,?,?,?)`,
      [username, hash, avatarUrl || null, CONFIG.STARTING_CASH]
    );
    req.session.userId = r.lastID;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;
  const db = await getDB();
  const u = await db.get("SELECT * FROM users WHERE username = ?", [username]);
  if (!u) return res.status(400).json({ error: "User not found" });
  if (!bcrypt.compareSync(password, u.password_hash)) return res.status(400).json({ error: "Invalid password" });
  req.session.userId = u.id;
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => req.session.destroy(() => res.json({ ok: true })));

// ---------- MARKET ----------
app.get("/api/market", async (req, res) => {
  const db = await getDB();
  const stocks = await db.all("SELECT * FROM stocks ORDER BY symbol");
  const cryptos = await db.all("SELECT * FROM cryptos ORDER BY symbol");
  res.json({ stocks, cryptos });
});

// Buy/Sell stock
app.post("/api/trade/stock", requireAuth, async (req, res) => {
  const { symbol, side, shares } = req.body;
  const qty = Math.max(1, parseInt(shares || 0));
  const db = await getDB();
  const u = await db.get("SELECT * FROM users WHERE id = ?", [req.session.userId]);
  const s = await db.get("SELECT * FROM stocks WHERE symbol = ?", [symbol]);
  if (!s) return res.status(400).json({ error: "Stock not found" });

  if (side === "buy") {
    const cost = s.price * qty;
    if (u.balance < cost) return res.status(400).json({ error: "Insufficient funds" });
    await db.run("UPDATE users SET balance = balance - ? WHERE id = ?", [cost, u.id]);
    await db.run(
      `INSERT INTO holdings(user_id,symbol,type,shares) VALUES(?,?,'stock',?)
       ON CONFLICT(user_id, symbol, type) DO UPDATE SET shares = shares + excluded.shares`,
      [u.id, symbol, qty]
    );
    await db.run(
      `INSERT INTO transactions(user_id,type,side,symbol,price,shares,ts)
       VALUES(?, 'stock','buy', ?, ?, ?, ?)`,
      [u.id, symbol, s.price, qty, nowSec()]
    );
    await db.run(
      "UPDATE stocks SET price = MAX(?, price + ?), last_change = ? , buy_count_24h = buy_count_24h + 1 WHERE symbol = ?",
      [CONFIG.MIN_PRICE, CONFIG.STOCK_DELTA_ON_TRADE, CONFIG.STOCK_DELTA_ON_TRADE, symbol]
    );
  } else {
    const h = await db.get(
      "SELECT * FROM holdings WHERE user_id = ? AND symbol = ? AND type = 'stock'",
      [u.id, symbol]
    );
    if (!h || h.shares < qty) return res.status(400).json({ error: "Not enough shares" });
    await db.run("UPDATE holdings SET shares = shares - ? WHERE user_id = ? AND symbol = ? AND type = 'stock'",
      [qty, u.id, symbol]
    );
    const proceeds = s.price * qty;
    await db.run("UPDATE users SET balance = balance + ? WHERE id = ?", [proceeds, u.id]);
    await db.run(
      `INSERT INTO transactions(user_id,type,side,symbol,price,shares,ts)
       VALUES(?, 'stock','sell', ?, ?, ?, ?)`,
      [u.id, symbol, s.price, qty, nowSec()]
    );
    await db.run(
      "UPDATE stocks SET price = MAX(?, price - ?), last_change = ? WHERE symbol = ?",
      [CONFIG.MIN_PRICE, CONFIG.STOCK_DELTA_ON_TRADE, -CONFIG.STOCK_DELTA_ON_TRADE, symbol]
    );
  }
  res.json({ ok: true });
});

// Buy/Sell crypto (tracks invested via transactions; portfolio shows coins owned + invested sum)
app.post("/api/trade/crypto", requireAuth, async (req, res) => {
  const { symbol, side, amount } = req.body;
  const qty = Math.max(0.0001, parseFloat(amount || 0));
  const db = await getDB();
  const u = await db.get("SELECT * FROM users WHERE id = ?", [req.session.userId]);
  const c = await db.get("SELECT * FROM cryptos WHERE symbol = ?", [symbol]);
  if (!c) return res.status(400).json({ error: "Coin not found" });

  const keyType = "crypto";

  if (side === "buy") {
    const cost = c.price * qty;
    if (u.balance < cost) return res.status(400).json({ error: "Insufficient funds" });
    await db.run("UPDATE users SET balance = balance - ? WHERE id = ?", [cost, u.id]);
    await db.run(
      `INSERT INTO holdings(user_id,symbol,type,shares) VALUES(?,?,'crypto',?)
       ON CONFLICT(user_id, symbol, type) DO UPDATE SET shares = shares + excluded.shares`,
      [u.id, symbol, qty]
    );
    await db.run(
      `INSERT INTO transactions(user_id,type,side,symbol,price,shares,ts)
       VALUES(?, 'crypto','buy', ?, ?, ?, ?)`,
      [u.id, symbol, c.price, qty, nowSec()]
    );
    await db.run(
      "UPDATE cryptos SET price = MAX(?, price + ?), last_change = ? , buy_count_24h = buy_count_24h + 1 WHERE symbol = ?",
      [CONFIG.MIN_PRICE, CONFIG.STOCK_DELTA_ON_TRADE, CONFIG.STOCK_DELTA_ON_TRADE, symbol]
    );
  } else {
    const h = await db.get(
      "SELECT * FROM holdings WHERE user_id = ? AND symbol = ? AND type = 'crypto'",
      [u.id, symbol]
    );
    if (!h || h.shares < qty) return res.status(400).json({ error: "Not enough coins" });
    await db.run(
      "UPDATE holdings SET shares = shares - ? WHERE user_id = ? AND symbol = ? AND type = 'crypto'",
      [qty, u.id, symbol]
    );
    const proceeds = c.price * qty;
    await db.run("UPDATE users SET balance = balance + ? WHERE id = ?", [proceeds, u.id]);
    await db.run(
      `INSERT INTO transactions(user_id,type,side,symbol,price,shares,ts)
       VALUES(?, 'crypto','sell', ?, ?, ?, ?)`,
      [u.id, symbol, c.price, qty, nowSec()]
    );
    await db.run(
      "UPDATE cryptos SET price = MAX(?, price - ?), last_change = ? WHERE symbol = ?",
      [CONFIG.MIN_PRICE, CONFIG.STOCK_DELTA_ON_TRADE, -CONFIG.STOCK_DELTA_ON_TRADE, symbol]
    );
  }
  res.json({ ok: true });
});

// Portfolio: balance, holdings, transactions, plus crypto invested total by symbol
app.get("/api/portfolio", requireAuth, async (req, res) => {
  const db = await getDB();
  const u = await db.get("SELECT * FROM users WHERE id = ?", [req.session.userId]);

  const holdings = await db.all("SELECT * FROM holdings WHERE user_id = ?", [u.id]);
  const tx = await db.all(
    "SELECT * FROM transactions WHERE user_id = ? ORDER BY ts DESC LIMIT 200",
    [u.id]
  );

  // invested for crypto = sum of (buy price * qty) - proportional reduction on sells
  // (For MVP we’ll just show coins owned & invested sum computed from buys minus sells proportionally)
  const invested = {};
  const bySymbol = {};
  for (const t of tx.slice().reverse()) { // oldest first
    if (t.type !== "crypto") continue;
    bySymbol[t.symbol] ||= { coins: 0, invested: 0 };
    if (t.side === "buy") {
      bySymbol[t.symbol].coins += t.shares;
      bySymbol[t.symbol].invested += t.price * t.shares;
    } else {
      // reduce invested proportionally
      const totalCoins = bySymbol[t.symbol].coins || 0;
      const sell = t.shares;
      if (totalCoins > 0) {
        const proportion = sell / totalCoins;
        bySymbol[t.symbol].invested -= bySymbol[t.symbol].invested * proportion;
        bySymbol[t.symbol].coins -= sell;
      }
    }
  }
  for (const [sym, v] of Object.entries(bySymbol)) {
    invested[sym] = Math.max(0, v.invested);
  }

  res.json({ balance: u.balance, holdings, transactions: tx, invested });
});

// Leaderboard: net worth & profit
app.get("/api/leaderboard", async (req, res) => {
  const db = await getDB();
  const users = await db.all("SELECT id, username, avatar_url, balance FROM users");
  const stocks = await db.all("SELECT symbol, price FROM stocks");
  const cryptos = await db.all("SELECT symbol, price FROM cryptos");
  const priceMap = Object.fromEntries(stocks.map(s=>[s.symbol, s.price]));
  const coinMap  = Object.fromEntries(cryptos.map(c=>[c.symbol, c.price]));

  const rows = [];
  for (const u of users) {
    const h = await db.all("SELECT symbol, type, shares FROM holdings WHERE user_id = ?", [u.id]);
    let stockValue = 0, cryptoValue = 0;
    for (const r of h) {
      if (r.type === "stock") stockValue += (priceMap[r.symbol] || 0) * r.shares;
      else cryptoValue += (coinMap[r.symbol] || 0) * r.shares;
    }
    const netWorth = u.balance + stockValue + cryptoValue;
    const profit = netWorth - CONFIG.STARTING_CASH;
    rows.push({ username: u.username, avatar_url: u.avatar_url, netWorth, profit });
  }
  rows.sort((a,b)=> b.netWorth - a.netWorth);
  res.json({ top: rows.slice(0,20) });
});

// Trending (top by 24h buys)
app.get("/api/trending", async (req, res) => {
  const db = await getDB();
  const stocks = await db.all("SELECT name, symbol, price, buy_count_24h FROM stocks");
  const cryptos = await db.all("SELECT name, symbol, price, buy_count_24h FROM cryptos");
  const all = [...stocks, ...cryptos].sort((a,b)=> (b.buy_count_24h||0)-(a.buy_count_24h||0));
  res.json({ top3: all.slice(0,3), all });
});

// Fake news
app.get("/api/news", async (req, res) => {
  const db = await getDB();
  const items = [
    ...(await db.all("SELECT name, symbol FROM stocks")),
    ...(await db.all("SELECT name, symbol FROM cryptos"))
  ];
  const templates = [
    "{name} ({symbol}) surges after rumors of a secret collab.",
    "{name} ({symbol}) tanks after getting cooked in group chat.",
    "{name} ({symbol}) moons after clutch play.",
    "{name} ({symbol}) dips as traders take profits.",
    "{name} ({symbol}) rebounds after bailout money drops."
  ];
  const pick = a => a[Math.floor(Math.random()*a.length)];
  const news = Array.from({length:5}, ()=>{
    const it = pick(items);
    return {
      ts: Date.now(),
      text: pick(templates).replace("{name}", it.name).replace("{symbol}", it.symbol)
    };
  });
  res.json({ news });
});

// Admin send
app.post("/api/admin/send", requireAuth, async (req, res) => {
  const db = await getDB();
  if (!(await isAdmin(db, req))) return res.status(403).json({ error: "Admin only" });
  const { username, amount } = req.body;
  const u = await db.get("SELECT * FROM users WHERE username = ?", [username]);
  if (!u) return res.status(400).json({ error: "User not found" });
  const amt = Math.max(0, Number(amount || 0));
  await db.run("UPDATE users SET balance = balance + ? WHERE id = ?", [amt, u.id]);
  res.json({ ok: true });
});

app.post("/api/admin/sendAll", requireAuth, async (req, res) => {
  const db = await getDB();
  if (!(await isAdmin(db, req))) return res.status(403).json({ error: "Admin only" });
  const { amount } = req.body;
  const amt = Math.max(0, Number(amount || 0));
  await db.run("UPDATE users SET balance = balance + ?", [amt]);
  res.json({ ok: true });
});

// Bonuses (called on portfolio load)
app.post("/api/ping", requireAuth, async (req, res) => {
  const db = await getDB();
  const u = await db.get("SELECT * FROM users WHERE id = ?", [req.session.userId]);
  const now = nowSec();

  if (CONFIG.ENABLE_WEEKLY_BONUS) {
    if (!u.last_weekly || now - u.last_weekly >= 7*24*3600) {
      await db.run("UPDATE users SET balance = balance + ?, last_weekly = ? WHERE id = ?",
        [CONFIG.WEEKLY_BONUS_AMOUNT, now, u.id]);
    }
  }
  if (CONFIG.ENABLE_MONTHLY_BONUS) {
    const last = new Date((u.last_monthly||0)*1000);
    const d = new Date();
    if (last.getMonth() !== d.getMonth() || last.getFullYear() !== d.getFullYear()) {
      await db.run("UPDATE users SET balance = balance + ?, last_monthly = ? WHERE id = ?",
        [CONFIG.MONTHLY_BONUS_AMOUNT, now, u.id]);
    }
  }
  res.json({ ok: true });
});

// Ticker (with 🔥 for top 3)
app.get("/api/ticker", async (req, res) => {
  const db = await getDB();
  const s = await db.all("SELECT name,symbol,price,last_change,buy_count_24h FROM stocks");
  const c = await db.all("SELECT name,symbol,price,last_change,buy_count_24h FROM cryptos");
  const items = [...s, ...c];
  const top3 = [...items].sort((a,b)=> (b.buy_count_24h||0)-(a.buy_count_24h||0)).slice(0,3).map(x=>x.symbol);
  const final = items.map(x => ({ ...x, fire: top3.includes(x.symbol) }));
  res.json({ items: final });
});

// Random market fluctuation job
if (CONFIG.ENABLE_RANDOM_FLUCTUATION) {
  setInterval(async () => {
    const db = await getDB();
    const range = CONFIG.RANDOM_FLUCTUATION_RANGE;

    const nudge = async (table) => {
      const rows = await db.all(`SELECT symbol, price FROM ${table}`);
      for (const row of rows) {
        const delta = Math.floor(Math.random()*(range*2+1)) - range; // -range..+range
        const next = Math.max(CONFIG.MIN_PRICE, row.price + delta);
        await db.run(`UPDATE ${table} SET price = ?, last_change = ? WHERE symbol = ?`,
          [next, next - row.price, row.symbol]);
      }
    };
    await nudge("stocks");
    await nudge("cryptos");
  }, CONFIG.RANDOM_FLUCTUATION_MS);
}

// ---------- PAGES ----------
app.get("/", (req,res)=> res.sendFile(path.join(__dirname, "public/index.html")));
["login","signup","portfolio","leaderboard","trending","crypto","stock","news","admin"].forEach(p=>{
  app.get("/"+p, (req,res)=> res.sendFile(path.join(__dirname, `public/${p}.html`)));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, ()=> console.log("SKUMS Stocks running on http://localhost:"+PORT));
