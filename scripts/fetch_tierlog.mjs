import fs from "node:fs/promises";

const SUPABASE_URL = "https://asjqtqxvwipqmtpcatvz.supabase.co";
const ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFzanF0cXh2d2lwcW10cGNhdHZ6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI2MTIwMTAsImV4cCI6MjA4ODE4ODAxMH0.F3MH860IkGYxWpk-b8lHNljN_YHuzos1oEc6HXvgyEc";

const FORMAT = process.env.TIERLOG_FORMAT || "ND";
const DAYS = Number(process.env.TIERLOG_DAYS || 14);
const TOP_N = Number(process.env.TIERLOG_TOP_N || 15);
const SLEEP_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function formatJstDate(date) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(date);
}

async function getAccessToken() {
  const email = (process.env.TIERLOG_EMAIL || "").trim();
  const password = (process.env.TIERLOG_PASSWORD || "").trim();

  if (email && password) {
    console.log("Auth mode: email/password");
    const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        apikey: ANON_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email, password }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Password sign-in failed (${res.status}): ${text}`);
    }

    const data = await res.json();
    const token = data.access_token || data.session?.access_token;
    if (!token) {
      throw new Error("Password sign-in succeeded but access_token was missing.");
    }
    return { accessToken: token, shouldSignOut: true };
  }

  console.log("Auth mode: anon key (no login)");
  return { accessToken: ANON_KEY, shouldSignOut: false };
}

async function signOut(accessToken) {
  try {
    await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
      method: "POST",
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${accessToken}`,
      },
    });
  } catch {
    // ログアウト失敗時は無視して終了
  }
}

async function callRpc(path, body, accessToken) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${path}`, {
    method: "POST",
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`RPC ${path} failed (${res.status}): ${text}`);
  }
  return res.json();
}

function selectTopDecksByLatestDay(trend, opponentStats, topN) {
  if (Array.isArray(trend) && trend.length > 0) {
    let latestDate = "";
    const latestCounts = new Map();
    const totalCounts = new Map();

    for (const r of trend) {
      const dt = String(r.period_start || "");
      const nm = String(r.deck_name || "");
      const cnt = Number(r.battle_count) || 0;
      if (!dt || !nm) continue;
      if (dt > latestDate) latestDate = dt;
      totalCounts.set(nm, (totalCounts.get(nm) || 0) + cnt);
    }

    for (const r of trend) {
      if (String(r.period_start || "") !== latestDate) continue;
      const nm = String(r.deck_name || "");
      const cnt = Number(r.battle_count) || 0;
      if (!nm) continue;
      latestCounts.set(nm, (latestCounts.get(nm) || 0) + cnt);
    }

    if (latestCounts.size > 0) {
      const sorted = Array.from(totalCounts.keys()).sort((a, b) => {
        const diff = (latestCounts.get(b) || 0) - (latestCounts.get(a) || 0);
        if (diff !== 0) return diff;
        return (totalCounts.get(b) || 0) - (totalCounts.get(a) || 0);
      });
      const dayTotal = Array.from(latestCounts.values()).reduce((s, v) => s + v, 0);
      return {
        latestDate,
        dayTotal,
        topDecks: sorted.slice(0, topN),
      };
    }
  }

  // フォールバック（trendが空だった場合のみ全体分布から選定）
  const fallback = [...(opponentStats || [])]
    .sort((a, b) => (Number(b.total) || 0) - (Number(a.total) || 0))
    .slice(0, topN)
    .map((d) => d.deck_name);
  return { latestDate: "", dayTotal: 0, topDecks: fallback };
}

async function main() {
  const now = new Date();
  // 当日分の途中集計が混ざるのを防ぐため、終了日はJSTの前日（丸1日確定分）に固定
  const end = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const start = new Date(end.getTime() - (DAYS - 1) * 24 * 60 * 60 * 1000);
  const startDate = formatJstDate(start);
  const endDate = formatJstDate(end);

  console.log(`Fetching Tierlog (${FORMAT}) ${startDate} ~ ${endDate}, Top ${TOP_N} (by latest day)`);

  const { accessToken, shouldSignOut } = await getAccessToken();
  if (shouldSignOut) {
    await sleep(SLEEP_MS);
  }

  try {
    // 1. 全体対面分布（1リクエスト）
    const opponentStats = await callRpc(
      "get_global_opponent_deck_stats_range",
      { p_start_date: startDate, p_end_date: endDate, p_format: FORMAT },
      accessToken
    );
    await sleep(SLEEP_MS);

    // 2. 日次シェア推移（1000件ずつ取得）
    const trend = [];
    for (let offset = 0; offset < 10000; offset += 1000) {
      const chunk = await callRpc(
        `get_deck_trend_range?order=period_start.asc,deck_name.asc&offset=${offset}&limit=1000`,
        { p_start_date: startDate, p_end_date: endDate, p_format: FORMAT },
        accessToken
      );
      trend.push(...chunk);
      if (chunk.length < 1000) break;
      await sleep(SLEEP_MS);
    }

    // 3. 前日（最新日）シェア上位Nデッキの詳細戦績を取得（相性勝率は期間全体で集計）
    const { latestDate, dayTotal, topDecks } = selectTopDecksByLatestDay(
      trend,
      opponentStats,
      TOP_N
    );
    console.log(
      `Selected Top ${topDecks.length} decks by ${latestDate || endDate} (${dayTotal} games)`
    );

    const deckDetails = {};
    for (const deckName of topDecks) {
      await sleep(SLEEP_MS);
      console.log(`  detail: ${deckName}`);
      deckDetails[deckName] = await callRpc(
        "get_global_deck_detail_stats",
        {
          p_deck_name: deckName,
          p_format: FORMAT,
          p_start_date: startDate,
          p_end_date: endDate,
        },
        accessToken
      );
    }

    const bundle = {
      schema_version: "tierlog_bundle_v1",
      format: FORMAT,
      fetched_at: new Date().toISOString(),
      start_date: startDate,
      end_date: endDate,
      share_date: latestDate || endDate,
      opponent_stats: opponentStats,
      deck_trend: trend,
      deck_details: deckDetails,
    };

    await fs.writeFile("tierlog_latest.json", JSON.stringify(bundle, null, 2), "utf8");
    console.log(
      `Saved tierlog_latest.json (${topDecks.length} decks, ${trend.length} trend rows, share_date=${bundle.share_date})`
    );
  } finally {
    if (shouldSignOut) {
      await signOut(accessToken);
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
