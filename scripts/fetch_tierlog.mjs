import fs from "node:fs/promises";

const SUPABASE_URL = "https://asjqtqxvwipqmtpcatvz.supabase.co";
const ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFzanF0cXh2d2lwcW10cGNhdHZ6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI2MTIwMTAsImV4cCI6MjA4ODE4ODAxMH0.F3MH860IkGYxWpk-b8lHNljN_YHuzos1oEc6HXvgyEc";

const FORMAT = process.env.TIERLOG_FORMAT || "ND";
const DAYS = Number(process.env.TIERLOG_DAYS || 14);
const TOP_N = Number(process.env.TIERLOG_TOP_N || 8);
const SLEEP_MS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function formatJstDate(date) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(date);
}

async function signInAsGuest() {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
    method: "POST",
    headers: {
      apikey: ANON_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Guest sign-in failed (${res.status}): ${text}`);
  }

  const data = await res.json();
  const token = data.access_token || data.session?.access_token;
  if (!token) {
    throw new Error("Guest sign-in succeeded but access_token was missing.");
  }
  return token;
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

async function main() {
  const now = new Date();
  const start = new Date(now.getTime() - (DAYS - 1) * 24 * 60 * 60 * 1000);
  const startDate = formatJstDate(start);
  const endDate = formatJstDate(now);

  console.log(`Fetching Tierlog (${FORMAT}) ${startDate} ~ ${endDate}, Top ${TOP_N}`);

  const accessToken = await signInAsGuest();
  await sleep(SLEEP_MS);

  try {
    // 1. 全体対面分布（1リクエスト）
    const opponentStats = await callRpc(
      "get_global_opponent_deck_stats_range",
      { p_start_date: startDate, p_end_date: endDate, p_format: FORMAT },
      accessToken
    );
    await sleep(SLEEP_MS);

    // 2. 日次シェア推移（1〜2リクエスト）
    const trend = [];
    for (let offset = 0; offset <= 1000; offset += 1000) {
      const chunk = await callRpc(
        `get_deck_trend_range?order=period_start.asc,deck_name.asc&offset=${offset}&limit=1000`,
        { p_start_date: startDate, p_end_date: endDate, p_format: FORMAT },
        accessToken
      );
      trend.push(...chunk);
      if (chunk.length < 1000) break;
      await sleep(SLEEP_MS);
    }

    // 3. 上位Nデッキの詳細戦績（Nリクエスト）
    const topDecks = [...opponentStats]
      .sort((a, b) => (b.total || 0) - (a.total || 0))
      .slice(0, TOP_N)
      .map((d) => d.deck_name);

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
      type: "tierlog_bundle_v1",
      format: "tierlog_bundle_v1",
      fetched_at: new Date().toISOString(),
      game_format: FORMAT,
      start_date: startDate,
      end_date: endDate,
      opponent_stats: opponentStats,
      trend,
      deck_details: deckDetails,
    };

    await fs.writeFile("tierlog_latest.json", JSON.stringify(bundle, null, 2), "utf8");
    console.log(`Saved tierlog_latest.json (${topDecks.length} decks, ${trend.length} trend rows)`);
  } finally {
    await signOut(accessToken);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
