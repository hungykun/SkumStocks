// setup.mjs
import { getDB } from "./db.js";
import bcrypt from "bcryptjs";

const STOCKS = [
  ["Hung","HUNG"],["Pj","SAN"],["Carl","KARL"],["Yael","SLEEP"],["Luis","LUCO"],
  ["Angel","FLACO"],["Michael","MIKE"],["Enrique","KIKE"],["Nate","NATE"],
  ["Henry","HEN"],["Chris","AVILA"],["Cris","CRIS"],["Eros","EROS"],
  ["Brandon","BRDN"],["Chooch","COOCH"],["James","JAMES"]
];

const CRYPTOS = [
  ["Sunny","SUNY"],["Billy","BILY"],["Sadie","SAD"],["Puffers","PUFF"],
  ["Canelo","CANE"],["Miso","MISO"],["Casper","CSPR"]
];

const STARTING_CASH = 25000;
const START_PRICE = 100;

const adminUser = { username: "admin", password: "admin", avatarUrl: "" };

const schema = `
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS stocks;
DROP TABLE IF EXISTS cryptos;
DROP TABLE IF EXISTS holdings;
DROP TABLE IF EXISTS transactions;

CREATE TABLE users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  avatar_url TEXT,
  balance REAL NOT NULL DEFAULT 0,
  last_weekly INTEGER DEFAULT 0,
  last_monthly INTEGER DEFAULT 0,
  is_admin INTEGER DEFAULT 0
);

CREATE TABLE stocks(
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  buy_count_24h INTEGER DEFAULT 0,
  last_change REAL DEFAULT 0
);

CREATE TABLE cryptos(
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  buy_count_24h INTEGER DEFAULT 0,
  last_change REAL DEFAULT 0
);

CREATE TABLE holdings(
  user_id INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN('stock','crypto')),
  shares REAL NOT NULL,
  PRIMARY KEY(user_id, symbol, type)
);

CREATE TABLE transactions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  type TEXT NOT NULL,      -- 'stock' | 'crypto'
  side TEXT NOT NULL,      -- 'buy' | 'sell'
  symbol TEXT NOT NULL,
  price REAL NOT NULL,
  shares REAL NOT NULL,
  ts INTEGER NOT NULL
);
`;

async function main() {
  const db = await getDB();
  await db.exec(schema);

  // seed stocks
  for (const [name, sym] of STOCKS) {
    await db.run(`INSERT INTO stocks(symbol,name,price) VALUES(?,?,?)`, [sym, name, START_PRICE]);
  }
  // seed cryptos
  for (const [name, sym] of CRYPTOS) {
    await db.run(`INSERT INTO cryptos(symbol,name,price) VALUES(?,?,?)`, [sym, name, START_PRICE]);
  }

  // seed admin
  const hash = bcrypt.hashSync(adminUser.password, 10);
  await db.run(
    `INSERT INTO users(username,password_hash,avatar_url,balance,is_admin)
     VALUES(?,?,?,?,1)`,
    [adminUser.username, hash, adminUser.avatarUrl, STARTING_CASH]
  );

  console.log("✅ DB ready. Admin login: admin / admin");
  await db.close();
}

main();
