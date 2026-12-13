import fs from "node:fs";

const API_KEY = process.env.TWELVE_DATA_API_KEY;
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

if (!API_KEY || !BOT_TOKEN || !CHAT_ID) {
  throw new Error(
    "Missing one or more required GitHub Secrets: TWELVE_DATA_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID"
  );
}

const PAIRS = [
  { id: "XAUUSD", label: "XAU/USD", symbol: "XAU/USD", htf: "1day", ltf: "4h", triggerMode: "wick" },
  { id: "US30", label: "US30", symbol: "DJI", htf: "1day", ltf: "4h", triggerMode: "wick" },
  { id: "ETHUSD", label: "ETH/USD", symbol: "ETH/USD", htf: "1day", ltf: "4h", triggerMode: "wick" },
  { id: "BTCUSD", label: "BTC/USD", symbol: "BTC/USD", htf: "1day", ltf: "4h", triggerMode: "wick" }
];

const STATE_PATH = "state.json";

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function toCandle(row) {
  return {
    datetime: String(row.datetime),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close)
  };
}

function isValidCandle(c) {
  return (
    c &&
    Number.isFinite(c.open) &&
    Number.isFinite(c.high) &&
    Number.isFinite(c.low) &&
    Number.isFinite(c.close)
  );
}

function candleBias(c) {
  if (c.close > c.open) return "BULLISH";
  if (c.close < c.open) return "BEARISH";
  return "NEUTRAL";
}

function isOppositePullback(candle, htfBias) {
  if (htfBias === "BULLISH") return candle.close < candle.open;
  if (htfBias === "BEARISH") return candle.close > candle.open;
  return false;
}

async function fetchSeries(symbol, interval, outputsize = 30) {
  const url =
    `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}` +
    `&interval=${encodeURIComponent(interval)}&outputsize=${outputsize}&apikey=${encodeURIComponent(API_KEY)}`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Twelve Data HTTP ${res.status} for ${symbol} (${interval})`);
  }

  const data = await res.json();
  if (data.status === "error" || !Array.isArray(data.values)) {
    throw new Error(`Twelve Data error for ${symbol} (${interval}): ${data.message || "no values"}`);
  }

  // Twelve Data returns newest first; reverse to chronological (oldest -> newest)
  const candles = data.values.map(toCandle).filter(isValidCandle).reverse();
  if (candles.length < 3) {
    throw new Error(`Not enough closed candles for ${symbol} (${interval})`);
  }

  // Drop the last item in case it is an in-progress current candle, leaving closed candles
  return candles.slice(0, -1);
}

function evaluatePair(pair, closedHtfCandles, closedLtfCandles, prevState) {
  const latestHtf = closedHtfCandles[closedHtfCandles.length - 1];
  const latestLtf = closedLtfCandles[closedLtfCandles.length - 1];
  const detectedHtfBias = candleBias(latestHtf);

  let htfBias = prevState.htfBias || null;
  let anchorCandleTime = prevState.anchorCandleTime || null;
  let anchorInvalidationLevel =
    typeof prevState.anchorInvalidationLevel === "number" ? prevState.anchorInvalidationLevel : null;
  let pullbackEstablished = Boolean(prevState.pullbackEstablished);
  let pullbackCandleTime = prevState.pullbackCandleTime || null;
  let referenceLevel = typeof prevState.referenceLevel === "number" ? prevState.referenceLevel : null;
  let lastAlertKey = prevState.lastAlertKey || null;

  // Initialize or carry persistent HTF bias across new periods unless invalidated
  if (!htfBias || htfBias === "NEUTRAL") {
    if (detectedHtfBias === "BULLISH" || detectedHtfBias === "BEARISH") {
      htfBias = detectedHtfBias;
      anchorCandleTime = latestHtf.datetime;
      anchorInvalidationLevel = htfBias === "BULLISH" ? latestHtf.low : latestHtf.high;
      pullbackEstablished = false;
      pullbackCandleTime = null;
      referenceLevel = null;
    }
  } else {
    const invalidated =
      (htfBias === "BULLISH" && anchorInvalidationLevel !== null && latestHtf.low < anchorInvalidationLevel) ||
      (htfBias === "BEARISH" && anchorInvalidationLevel !== null && latestHtf.high > anchorInvalidationLevel);

    if (invalidated) {
      if (detectedHtfBias === "BULLISH" || detectedHtfBias === "BEARISH") {
        htfBias = detectedHtfBias;
        anchorCandleTime = latestHtf.datetime;
        anchorInvalidationLevel = htfBias === "BULLISH" ? latestHtf.low : latestHtf.high;
      } else {
        htfBias = null;
        anchorCandleTime = null;
        anchorInvalidationLevel = null;
      }
      pullbackEstablished = false;
      pullbackCandleTime = null;
      referenceLevel = null;
      lastAlertKey = null;
    } else if (
      latestHtf.datetime !== anchorCandleTime &&
      (detectedHtfBias === "BULLISH" || detectedHtfBias === "BEARISH")
    ) {
      if (detectedHtfBias === htfBias) {
        anchorCandleTime = latestHtf.datetime;
        anchorInvalidationLevel = htfBias === "BULLISH" ? latestHtf.low : latestHtf.high;
      }
    }
  }

  // Strictly gate alignment behind a confirmed LTF pullback candle after the HTF anchor
  if (htfBias === "BULLISH" || htfBias === "BEARISH") {
    const anchorTs = anchorCandleTime ? Date.parse(anchorCandleTime) : 0;
    const candidateLtf = closedLtfCandles.filter((c) => {
      const t = Date.parse(c.datetime);
      return Number.isFinite(t) ? t >= anchorTs : true;
    });

    for (const c of candidateLtf) {
      if (isOppositePullback(c, htfBias)) {
        pullbackEstablished = true;
        pullbackCandleTime = c.datetime;
        referenceLevel = htfBias === "BULLISH" ? c.high : c.low;
      }
    }
  }

  let aligned = false;
  let triggerPrice = null;

  if ((htfBias === "BULLISH" || htfBias === "BEARISH") && pullbackEstablished && referenceLevel !== null) {
    if (htfBias === "BULLISH") {
      const priceToCheck = pair.triggerMode === "close" ? latestLtf.close : latestLtf.high;
      if (priceToCheck > referenceLevel) {
        aligned = true;
        triggerPrice = priceToCheck;
      }
    } else if (htfBias === "BEARISH") {
      const priceToCheck = pair.triggerMode === "close" ? latestLtf.close : latestLtf.low;
      if (priceToCheck < referenceLevel) {
        aligned = true;
        triggerPrice = priceToCheck;
      }
    }
  }

  const alertKey = aligned
    ? `${pair.id}|${htfBias}|${anchorCandleTime}|${pullbackCandleTime}|${referenceLevel}|${pair.triggerMode}`
    : null;

  const shouldAlert = Boolean(aligned && alertKey && alertKey !== lastAlertKey);
  if (shouldAlert) {
    lastAlertKey = alertKey;
  }

  return {
    nextState: {
      htfBias,
      anchorCandleTime,
      anchorInvalidationLevel,
      pullbackEstablished,
      pullbackCandleTime,
      referenceLevel,
      lastAlertKey,
      lastCheckedAt: new Date().toISOString(),
      lastLtfCandleTime: latestLtf.datetime,
      aligned
    },
    shouldAlert,
    summary: {
      pair: pair.label,
      htfBias: htfBias || "NONE",
      pullbackEstablished,
      referenceLevel,
      aligned,
      shouldAlert,
      triggerPrice
    }
  };
}

async function sendTelegramAlert(pair, stateObj, triggerPrice) {
  const modeLabel = pair.triggerMode === "close" ? "Candle Close" : "Wick Break";
  const text = [
    `🚨 *Empire of Pips Confluence Radar*`,
    `*Pair:* ${pair.label} (${pair.htf.toUpperCase()} / ${pair.ltf.toUpperCase()})`,
    `*HTF Bias:* ${stateObj.htfBias}`,
    `*Pullback Ref:* ${stateObj.referenceLevel}`,
    `*Trigger (${modeLabel}):* ${triggerPrice}`,
    `*LTF Candle:* ${stateObj.lastLtfCandleTime}`
  ].join("\n");

  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      text,
      parse_mode: "Markdown"
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Telegram sendMessage failed (${res.status}): ${errText}`);
  }
}

async function run() {
  const state = loadState();

  for (const pair of PAIRS) {
    try {
      const closedHtf = await fetchSeries(pair.symbol, pair.htf, 20);
      const closedLtf = await fetchSeries(pair.symbol, pair.ltf, 60);
      const prevPairState = state[pair.id] || {};

      const { nextState, shouldAlert, summary } = evaluatePair(
        pair,
        closedHtf,
        closedLtf,
        prevPairState
      );

      state[pair.id] = nextState;

      if (shouldAlert) {
        await sendTelegramAlert(pair, nextState, summary.triggerPrice);
      }

      console.log(JSON.stringify(summary));
    } catch (err) {
      console.error(`[${pair.label}] Error:`, err.message);
    }
  }

  saveState(state);
}

run();
