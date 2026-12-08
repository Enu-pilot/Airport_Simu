import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Rng } from '../../../src/core/rng';
import { defaultCityNightOps } from '../../../src/core/economy/city';
import { addTurnaround, stepSimulation } from '../../../src/core/sim/simulation';
import { isPaxFinal, setFacilityEventModeForTest, setPaxEventModeForTest } from '../../../src/core/sim/passengers';
import { PAX_FINAL_STATES, type PaxState } from '../../../src/core/sim/types';
import { setBagEventModeForTest } from '../../../src/core/sim/baggage';
import { peekPerfSnapshot, resetPerfStats } from '../../../src/core/sim/perfStats';
import { cityCompany, citySim, DAY_SEC, H, linearLayout } from '../../audit/d_helpers';

/**
 * 2026-11-28 性能修正（passengers.ts classifySleep）: 建物に入っていない（area なし）到達不能グループは
 * retryAt が過ぎても stepGroup が waitSec++ しかしない。従来はイベント経路で毎 tick 起きて眠り直しており、
 * 件数に比例して tick が重くなっていた（nightInbound が 200 秒の制限を超えた原因）。
 * 結果（state 全体）が従来経路と一致し、覚醒グループ数が件数に比例しないことを確認する。
 */
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

function build() {
  const seed = 'stranded-idle';
  const c = cityCompany(seed, 'core');
  c.city!.nightOps = { ...defaultCityNightOps() };
  // ターミナルの無い直線空港: 到着旅客は建物に入れず area なしの stranded になって残る
  const s = citySim(linearLayout({ stands: 8 }), c, { seed, startTime: 12 * H });
  const rng = new Rng(`${seed}:in`);
  for (let i = 0; i < 10; i++) {
    const arr = 14 * H + rng.int(0, 4 * 3600);
    addTurnaround(s, i % 3 === 0 ? 'regional70' : 'narrow180', arr, { inboundDelaySec: rng.int(0, 30) * 60, departureAt: arr + 60 * 60 });
  }
  return s;
}

function run(event: boolean, ticks: number) {
  setPaxEventModeForTest(event);
  setFacilityEventModeForTest(event);
  setBagEventModeForTest(event);
  const s = build();
  const hashes: string[] = [];
  for (let t = 1; t <= ticks; t++) {
    stepSimulation(s);
    if (t % 1800 === 0) hashes.push(sha(JSON.stringify(s.state)));
  }
  return { s, hashes };
}

afterEach(() => {
  setPaxEventModeForTest(true);
  setFacilityEventModeForTest(true);
  setBagEventModeForTest(true);
  resetPerfStats();
});

describe('area なしの stranded グループの睡眠（2026-11-28 性能修正）', () => {
  it('イベント経路と従来経路で state 全体（waitSec を含む）が途中も最後も一致し、area なしの stranded が残る', { timeout: 120_000 }, () => {
    const ticks = DAY_SEC / 2;
    const legacy = run(false, ticks);
    const event = run(true, ticks);
    const stranded = Object.values(event.s.state.paxGroups).filter((g) => g.state === 'stranded' && !g.area);
    expect(stranded.length, '検査の前提: area なしの stranded がある').toBeGreaterThan(50);
    expect(stranded.every((g) => g.waitSec > 0)).toBe(true);
    expect(event.hashes).toEqual(legacy.hashes);
  });

  it('area なしの stranded は眠ったままで、毎 tick 起こされない（覚醒数が件数に比例しない）', { timeout: 120_000 }, () => {
    const { s } = run(true, DAY_SEC / 2);
    resetPerfStats();
    stepSimulation(s);
    const scale = peekPerfSnapshot().scale;
    const stranded = Object.values(s.state.paxGroups).filter((g) => g.state === 'stranded' && !g.area).length;
    expect(stranded).toBeGreaterThan(50);
    expect(scale?.paxSleeping ?? 0, JSON.stringify(scale)).toBeGreaterThanOrEqual(stranded);
    expect(scale?.paxAwake ?? 0, JSON.stringify(scale)).toBeLessThan(stranded / 10);
  });
});

describe('isPaxFinal（2026-12-08 軽量化: 毎 tick の終端判定を比較で書いたもの）', () => {
  it('PaxState のすべての値で PAX_FINAL_STATES と同じ判定', () => {
    // satisfies で PaxState の全値を型検査で強制する（新しい状態を足すと typecheck で気づく）
    const every = {
      toAirport: 1, accessWalk: 1, walking: 1, queuing: 1, inService: 1, dwelling: 1, boardingQueue: 1, boarded: 1, waitingBaggage: 1,
      exited: 1, stranded: 1, waitingFacility: 1, waitingTransport: 1, waitingBus: 1, onBus: 1, missed: 1, cancelled: 1,
    } satisfies Record<PaxState, 1>;
    for (const s of Object.keys(every) as PaxState[]) expect(isPaxFinal(s), s).toBe(PAX_FINAL_STATES.includes(s));
  });
});
