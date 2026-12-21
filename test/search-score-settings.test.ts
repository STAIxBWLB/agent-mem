import { expect, test } from "bun:test";
import * as score from "../src/memory/search-score.ts";

// #1129 T8 (D5): ranking weights become settings; at the built-in weights the SQL text and numeric scores stay byte-identical
// to main (captured at 70410461 before the change).
const GOLDEN = {"sql":"(((-(bm25(docs))) * CASE tier WHEN 'long' THEN 1.0 WHEN 'capture' THEN 0.5 ELSE 0.9 END) / (1.0 + max(0.0, ((julianday(?) - julianday(at)) / 30.0))))","sqlDetails":{"rawBm25Rank":"bm25(docs)","tierFactor":"CASE tier WHEN 'long' THEN 1.0 WHEN 'capture' THEN 0.5 ELSE 0.9 END","recencyFactor":"(1.0 / (1.0 + max(0.0, ((julianday(?) - julianday(at)) / 30.0))))"},"eventSql":"(CASE WHEN event = 'Record' THEN 1.5 WHEN event IN ('Stop', 'UserPromptSubmit', 'Title', 'Recap', 'Compact') THEN 1.25 ELSE 1.0 END)","scores":[2.142857142857143,0.47727272727272735,3.048387096774193],"weighted":[1.125,0.9375,0.75]};
const NOW = Date.parse("2026-12-20T00:00:00Z");

test("ranking at the built-in weights is byte-identical to main", () => {
  expect(score.rankedScoreSql()).toBe(GOLDEN.sql);
  expect(score.rankedScoreSqlDetails()).toEqual(GOLDEN.sqlDetails);
  expect(score.captureEventWeightSql("event")).toBe(GOLDEN.eventSql);
  expect([["long", "2026-12-01T00:00:00Z"], ["capture", "2026-10-01T00:00:00Z"], ["short", "2026-12-19T00:00:00Z"]].map(([tier, at]) => score.rankedScore(-3.5, tier!, at!, NOW))).toEqual(GOLDEN.scores);
  expect(["Record", "Stop", "PostToolUse"].map(event => score.captureWeightedScore(-2, event, "2026-12-10T00:00:00Z", NOW))).toEqual(GOLDEN.weighted);
});
