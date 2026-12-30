import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isWithinActiveHours } from "../src/config.ts";
import { evaluate, type Thresholds } from "../src/evaluate.ts";
import { CANDLE_MS, closedCandles, currentDayCandles, isStale, parseYahooChart } from "../src/fetch.ts";
import { formatAlert, telegramNotifier } from "../src/notify.ts";
import { calcRsi } from "../src/rsi.ts";
import { initialState } from "../src/state.ts";

// Wilder's classic worked example (StockCharts "RSI" spreadsheet), period 14.
const closes = [
  44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.0,
  46.03, 46.41, 46.22, 45.64, 46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03, 44.18, 44.22, 44.57, 43.42, 42.66,
  43.13,
];
const expected = [70.53, 66.32, 66.55, 69.41, 66.36, 57.97, 62.93, 63.26, 56.06, 62.38, 54.71, 50.42, 39.99, 41.46, 41.87, 45.46, 37.3, 33.08, 37.77];

test("RSI matches the reference series", () => {
  expected.forEach((value, i) => {
    const rsi = calcRsi(closes.slice(0, 15 + i), 14)!;
    assert.ok(Math.abs(rsi - value) < 0.1, `index ${14 + i}: got ${rsi}, expected ${value}`);
  });
});

test("RSI needs more than `period` closes and handles flat/one-way series", () => {
  assert.equal(calcRsi(closes.slice(0, 14), 14), null);
  assert.equal(calcRsi(Array(20).fill(5), 14), 50);
  assert.equal(calcRsi(Array.from({ length: 20 }, (_, i) => i), 14), 100);
});

const now = Date.UTC(2026, 10, 3, 10, 7, 0); // 10:07 UTC
const candleAt = (min: number) => ({ time: Date.UTC(2026, 10, 3, 10, min), close: 1 });

test("closedCandles drops the candle that is still forming", () => {
  const candles = [candleAt(0), candleAt(5)]; // 10:05 candle closes 10:10 > now
  assert.deepEqual(closedCandles(candles, now), [candleAt(0)]);
  assert.equal(closedCandles(candles, Date.UTC(2026, 10, 3, 10, 10)).length, 2); // exactly closed counts
});

test("session RSI excludes earlier local dates and waits for 15 closed candles", () => {
  const start = Date.parse("2026-11-12T08:00:00Z");
  const previous = Array.from({ length: 30 }, (_, i) => ({ time: Date.parse("2026-11-11T13:00:00Z") + i * CANDLE_MS, close: 100 + i }));
  const today = Array.from({ length: 15 }, (_, i) => ({ time: start + i * CANDLE_MS, close: 120 + i }));
  const candles = [...previous, ...today];
  const before = currentDayCandles(closedCandles(candles, start + 14 * CANDLE_MS), start + 14 * CANDLE_MS, "Europe/Berlin");
  const ready = currentDayCandles(closedCandles(candles, start + 15 * CANDLE_MS), start + 15 * CANDLE_MS, "Europe/Berlin");
  assert.equal(before.length, 14);
  assert.equal(calcRsi(before.map((c) => c.close)), null);
  assert.deepEqual(ready, today);
  assert.equal(calcRsi(ready.map((c) => c.close)), 100);
});

test("current-day selection uses the market timezone across midnight and DST", () => {
  const candles = [
    { time: Date.parse("2026-03-29T22:30:00Z"), close: 1 },
    { time: Date.parse("2026-03-29T23:30:00Z"), close: 2 },
  ];
  const now = Date.parse("2026-03-30T00:00:00Z");
  assert.deepEqual(currentDayCandles(candles, now, "Europe/London"), [candles[1]]);
  assert.deepEqual(currentDayCandles(candles, now, "Europe/Paris"), candles);
});

test("EU index alerts wait for today's 15 closed candles while other instruments keep history", () => {
  const script = `
    const start = Date.parse("2026-11-12T08:00:00Z");
    const count = Number(process.env.CANDLE_COUNT);
    Date.now = () => start + count * 300000;
    process.argv = [process.execPath, "src/run.ts", "--dry-run", "--force"];
    globalThis.fetch = async () => {
      const timestamps = [
        ...Array.from({ length: 30 }, (_, i) => Date.parse("2026-11-11T13:00:00Z") + i * 300000),
        ...Array.from({ length: count }, (_, i) => start + i * 300000),
      ];
      return Response.json({ chart: { result: [{
        timestamp: timestamps.map((t) => t / 1000),
        indicators: { quote: [{ close: timestamps.map((_, i) => 100 + i) }] },
      }] } });
    };
    await import("./src/run.ts");
  `;
  const run = (count: number) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    encoding: "utf8", env: { ...process.env, CANDLE_COUNT: String(count) },
  });
  const before = run(14);
  assert.equal(before.status, 0, before.stderr);
  for (const name of ["DAX", "FTSE 100", "CAC 40"]) {
    assert.ok(before.stdout.includes(`${name}: not enough candles for RSI (14/15), skipped`));
    assert.ok(!before.stdout.includes(`${name} - RSI(`));
  }
  assert.match(before.stdout, /S&P 500 futures - RSI\(/);
  const ready = run(15);
  assert.equal(ready.status, 0, ready.stderr);
  for (const name of ["DAX", "FTSE 100", "CAC 40"]) {
    assert.ok(ready.stdout.includes(`${name} - RSI(14, 5m) = 100.0`));
  }
});

test("isStale flags old or missing data", () => {
  const closed = [candleAt(0)]; // closed 10:05, 2 min ago
  assert.equal(isStale(closed, now, 20), false);
  assert.equal(isStale(closed, now + 19 * 60_000, 20), true);
  assert.equal(isStale([], now, 20), true);
  assert.equal(CANDLE_MS, 300_000);
});

test("parseYahooChart skips null closes", () => {
  const json = { chart: { result: [{ timestamp: [1, 2, 3], indicators: { quote: [{ close: [1, null, 3] }] } }] } };
  assert.deepEqual(parseYahooChart(json).map((c) => c.close), [1, 3]);
  assert.throws(() => parseYahooChart({ chart: { result: null, error: { description: "nope" } } }), /nope/);
});

const t: Thresholds = { oversold: 20, overbought: 80, cooldownMinutes: 30, notifyBackInside: false };
const min = 60_000;

test("alerts when crossing into a zone, not while staying in it", () => {
  const a = evaluate(initialState(), 17.8, 0, t);
  assert.equal(a.action, "alert");
  assert.equal(a.next.zone, "oversold");
  const b = evaluate(a.next, 15, 5 * min, t);
  assert.equal(b.action, "none");
  assert.equal(evaluate(initialState(), 85, 0, t).zone, "overbought");
  assert.equal(evaluate(initialState(), 50, 0, t).action, "none");
});

test("thresholds are exclusive", () => {
  assert.equal(evaluate(initialState(), 20, 0, t).action, "none");
  assert.equal(evaluate(initialState(), 80, 0, t).action, "none");
});

test("cooldown suppresses repeat alerts but state still follows RSI", () => {
  const first = evaluate(initialState(), 15, 0, t);
  const back = evaluate(first.next, 40, 5 * min, t);
  assert.equal(back.action, "none"); // back-inside off by default
  const again = evaluate(back.next, 15, 10 * min, t);
  assert.equal(again.action, "none");
  assert.equal(again.next.zone, "oversold");
  assert.equal(again.next.lastAlertAt, 0);
  const later = evaluate(evaluate(again.next, 40, 20 * min, t).next, 15, 31 * min, t);
  assert.equal(later.action, "alert");
});

test("optional back-inside message", () => {
  const first = evaluate(initialState(), 90, 0, t);
  const back = evaluate(first.next, 60, 5 * min, { ...t, notifyBackInside: true });
  assert.equal(back.action, "back-inside");
});

test("active hours follow Copenhagen time across DST", () => {
  const cfg = { timezone: "Europe/Copenhagen", activeHours: { start: "07:00", end: "20:00" } };
  // Summer (CEST = UTC+2): 05:00 UTC is 07:00 local.
  assert.equal(isWithinActiveHours(new Date("2026-07-15T05:00:00Z"), cfg), true);
  assert.equal(isWithinActiveHours(new Date("2026-07-15T04:55:00Z"), cfg), false);
  assert.equal(isWithinActiveHours(new Date("2026-07-15T17:55:00Z"), cfg), true);
  assert.equal(isWithinActiveHours(new Date("2026-07-15T18:00:00Z"), cfg), false);
  // Winter (CET = UTC+1): 06:00 UTC is 07:00 local.
  assert.equal(isWithinActiveHours(new Date("2026-01-14T05:55:00Z"), cfg), false);
  assert.equal(isWithinActiveHours(new Date("2026-01-14T06:00:00Z"), cfg), true);
  assert.equal(isWithinActiveHours(new Date("2026-01-14T18:55:00Z"), cfg), true);
  assert.equal(isWithinActiveHours(new Date("2026-01-14T19:00:00Z"), cfg), false);
  // Weekend.
  assert.equal(isWithinActiveHours(new Date("2026-07-18T10:00:00Z"), cfg), false);
});

test("alert message format", () => {
  const msg = formatAlert({
    name: "DAX", emoji: "🇩🇪", zone: "overbought", rsi: 76.9, period: 14,
    time: Date.UTC(2026, 0, 14, 9, 35), timezone: "Europe/Copenhagen",
  });
  assert.equal(msg, "🔺 🇩🇪 DAX - RSI(14, 5m) = 76.9 at 10:35 CET");
});

test("Telegram notifier sends each message to every configured chat", async () => {
  const originalFetch = globalThis.fetch;
  const chatIds: string[] = [];
  globalThis.fetch = async (_input, init) => {
    chatIds.push(JSON.parse(String(init?.body)).chat_id);
    return new Response("{}", { status: 200 });
  };
  try {
    await telegramNotifier("token", ["first-chat", "second-chat"]).send("alert");
    assert.deepEqual(chatIds, ["first-chat", "second-chat"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("workflow retries state pushes and saves state after check failures", () => {
  const workflow = readFileSync(new URL("../.github/workflows/rsi-check.yml", import.meta.url), "utf8");
  const saveStep = workflow.split("      - name: Save state\n")[1]?.split("      # GitHub's cron")[0];
  assert.ok(saveStep, "missing save-state step");
  assert.match(saveStep, /if: always\(\)/);
  assert.match(saveStep, /Saving state \(attempt \$attempt of 4\)/);
  assert.match(saveStep, /git push origin HEAD:state/);
  assert.match(saveStep, /Failed to save state after 4 attempts/);
});

test("workflow scheduling retries failures and reports exhausted retries", () => {
  const workflow = readFileSync(new URL("../.github/workflows/rsi-check.yml", import.meta.url), "utf8");
  const scheduleStep = workflow.split("      - name: Schedule next run\n")[1];
  assert.ok(scheduleStep, "missing scheduling step");
  const script = scheduleStep.split("        run: |\n")[1]?.replace(/^          /gm, "");
  assert.ok(script, "missing scheduling script");

  const mocks = `
    attempts=0
    date() { echo 300; }
    sleep() { echo "sleep $1"; }
    timeout() { shift; "$@"; }
    gh() {
      attempts=$((attempts + 1))
      echo "dispatch $attempts: $*"
      [ "$attempts" -gt "$FAILURES" ]
    }
  `;
  const run = (failures: number) => spawnSync("bash", ["-e", "-c", mocks + script], {
    encoding: "utf8", env: { ...process.env, FAILURES: String(failures) },
  });

  const immediate = run(0);
  assert.equal(immediate.status, 0);
  assert.equal((immediate.stdout.match(/dispatch \d+:/g) ?? []).length, 1);
  assert.doesNotMatch(immediate.stdout, /retrying/);

  const recovered = run(2);
  assert.equal(recovered.status, 0);
  assert.match(recovered.stdout, /sleep 10/);
  assert.match(recovered.stdout, /sleep 20/);
  assert.equal((recovered.stdout.match(/dispatch \d+:/g) ?? []).length, 3);
  assert.match(recovered.stdout, /dispatch 3: workflow run rsi-check.yml --ref main/);

  const failed = run(4);
  assert.equal(failed.status, 1);
  assert.equal((failed.stdout.match(/dispatch \d+:/g) ?? []).length, 4);
  assert.match(failed.stdout, /sleep 40/);
  assert.match(failed.stdout, /::error::Failed to schedule the next run after 4 attempts/);
});
