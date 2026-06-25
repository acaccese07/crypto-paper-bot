// Crypto Paper Trader — bot tick
// Runs once per GitHub Actions invocation: fetches fresh price history for
// each coin, computes the same indicator signals as the original dashboard,
// decides whether to trade, and reads/writes the shared state in Supabase.

import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY env vars.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

const COINS = [
  { id: 'ripple',    symbol: 'XRP' },
  { id: 'bitcoin',   symbol: 'BTC' },
  { id: 'ethereum',  symbol: 'ETH' },
  { id: 'solana',    symbol: 'SOL' },
  { id: 'cardano',   symbol: 'ADA' },
  { id: 'dogecoin',  symbol: 'DOGE' }
];

const TRADE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes between trades per coin
const BUY_THRESHOLD = 0.2;
const SELL_THRESHOLD = -0.2;

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function sma(arr, period) {
  const s = arr.slice(-period);
  return s.reduce((a, b) => a + b, 0) / s.length;
}

function computeRSI(arr, period) {
  if (arr.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = arr.length - period; i < arr.length; i++) {
    const diff = arr[i] - arr[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  const avgGain = gains / period, avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + avgGain / avgLoss));
}

function computeSignals(prices) {
  if (prices.length < 20) return null;
  const smaShort = sma(prices, 5), smaLong = sma(prices, 20);
  const crossSignal = clamp(((smaShort - smaLong) / smaLong) * 25, -1, 1);
  const rocPeriod = Math.min(10, prices.length - 1);
  const roc = (prices[prices.length - 1] - prices[prices.length - 1 - rocPeriod]) / prices[prices.length - 1 - rocPeriod];
  const momentumSignal = clamp(roc * 20, -1, 1);
  const rsi = computeRSI(prices, 14);
  const rsiSignal = clamp((50 - rsi) / 20, -1, 1);
  return { crossSignal, momentumSignal, rsiSignal };
}

async function fetchHistory(coinId) {
  const url = `https://api.coingecko.com/api/v3/coins/${coinId}/market_chart?vs_currency=cad&days=1`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`CoinGecko fetch failed for ${coinId}: ${res.status}`);
  const data = await res.json();
  return (data.prices || []).map(p => p[1]);
}

async function main() {
  const { data: settings, error: settingsErr } = await supabase
    .from('bot_settings').select('*').eq('id', 1).maybeSingle();

  if (settingsErr) { console.error(settingsErr); process.exit(1); }
  if (!settings) { console.log('Bot not initialized yet (no starting balance set) — skipping this tick.'); return; }

  const { data: coinRows, error: coinErr } = await supabase.from('coin_state').select('*');
  if (coinErr) { console.error(coinErr); process.exit(1); }
  const coinState = {};
  coinRows.forEach(r => { coinState[r.coin_id] = r; });

  let cash = Number(settings.cash);
  const tradesToInsert = [];
  const coinUpdates = [];

  for (const c of COINS) {
    let prices;
    try {
      prices = await fetchHistory(c.id);
    } catch (e) {
      console.log('Skipping', c.symbol, '-', e.message);
      continue;
    }
    const signals = computeSignals(prices);
    if (!signals) continue;
    const price = prices[prices.length - 1];

    let cs = coinState[c.id] || {
      coin_id: c.id, qty: 0, avg_cost: 0,
      weight_cross: 0.4, weight_momentum: 0.3, weight_rsi: 0.3,
      last_buy_cross: 0, last_buy_momentum: 0, last_buy_rsi: 0,
      last_trade_time: null
    };

    const score = cs.weight_cross * signals.crossSignal + cs.weight_momentum * signals.momentumSignal + cs.weight_rsi * signals.rsiSignal;
    const lastTradeMs = cs.last_trade_time ? new Date(cs.last_trade_time).getTime() : 0;
    const cooledDown = (Date.now() - lastTradeMs) >= TRADE_COOLDOWN_MS;

    if (settings.running && cooledDown) {
      const sizeFrac = settings.risk_pct * clamp(Math.abs(score) / 0.6, 0.3, 1);

      if (score > BUY_THRESHOLD && cash > 1) {
        let usd = cash * sizeFrac;
        if (usd < 1) usd = Math.min(1, cash);
        const qty = usd / price;
        cs.avg_cost = cs.qty > 0 ? (cs.avg_cost * cs.qty + price * qty) / (cs.qty + qty) : price;
        cs.qty = Number(cs.qty) + qty;
        cash -= usd;
        cs.last_buy_cross = signals.crossSignal;
        cs.last_buy_momentum = signals.momentumSignal;
        cs.last_buy_rsi = signals.rsiSignal;
        cs.last_trade_time = new Date().toISOString();
        tradesToInsert.push({ coin: c.symbol, side: 'BUY', price, qty, value: usd, score, pnl: null });
        console.log('BUY', c.symbol, qty.toFixed(6), '@', price);

      } else if (score < SELL_THRESHOLD && Number(cs.qty) > 0.000001) {
        const sellQty = Number(cs.qty) * sizeFrac;
        const proceeds = sellQty * price;
        const pnl = (price - cs.avg_cost) * sellQty;
        cash += proceeds;
        cs.qty = Number(cs.qty) - sellQty;
        if (cs.qty < 0.000001) { cs.qty = 0; cs.avg_cost = 0; }
        cs.last_trade_time = new Date().toISOString();
        tradesToInsert.push({ coin: c.symbol, side: 'SELL', price, qty: sellQty, value: proceeds, score, pnl });
        console.log('SELL', c.symbol, sellQty.toFixed(6), '@', price, 'pnl', pnl.toFixed(4));

        const sign = pnl > 0 ? 1 : (pnl < 0 ? -1 : 0);
        if (sign !== 0) {
          const lr = settings.learning_rate;
          let wc = clamp(cs.weight_cross + lr * sign * cs.last_buy_cross, 0.05, 1);
          let wm = clamp(cs.weight_momentum + lr * sign * cs.last_buy_momentum, 0.05, 1);
          let wr = clamp(cs.weight_rsi + lr * sign * cs.last_buy_rsi, 0.05, 1);
          const sum = wc + wm + wr;
          cs.weight_cross = wc / sum; cs.weight_momentum = wm / sum; cs.weight_rsi = wr / sum;
        }
      }
    }

    coinUpdates.push(cs);
  }

  for (const cs of coinUpdates) {
    const { coin_id, qty, avg_cost, weight_cross, weight_momentum, weight_rsi,
      last_buy_cross, last_buy_momentum, last_buy_rsi, last_trade_time } = cs;
    const { error } = await supabase.from('coin_state').upsert({
      coin_id, qty, avg_cost, weight_cross, weight_momentum, weight_rsi,
      last_buy_cross, last_buy_momentum, last_buy_rsi, last_trade_time,
      updated_at: new Date().toISOString()
    });
    if (error) console.error('coin_state upsert error', coin_id, error);
  }

  if (tradesToInsert.length) {
    const { error } = await supabase.from('trades').insert(tradesToInsert);
    if (error) console.error('trades insert error', error);
  }

  const { error: updErr } = await supabase.from('bot_settings')
    .update({ cash, updated_at: new Date().toISOString() }).eq('id', 1);
  if (updErr) console.error('bot_settings update error', updErr);

  console.log('Tick complete. Trades this run:', tradesToInsert.length);
}

main().catch(e => { console.error(e); process.exit(1); });
