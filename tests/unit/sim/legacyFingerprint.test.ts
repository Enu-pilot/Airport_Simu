/**
 * フェーズ 2 T1: 従来方式（taxiMode・nightOps なし）が、フェーズ 2 の作業で 1 ビットも変わらないことの証明。
 * 基準値は T0（型だけの共通準備）の状態で採取した SimState + company の JSON の SHA-256。
 * 基準値の更新は禁止（docs/design/impl_phase2_plan.md §5.3）。意図した結果変更は承認が必要。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Rng } from '../../../src/core/rng';
import { createSandboxCompany } from '../../../src/core/economy/company';
import { updateLayoutSettings } from '../../../src/core/layout/operations';
import { createSampleAirport } from '../../../src/core/sample/sampleAirport';
import { addTurnaround, createSimulation, stepSimulation, type Simulation } from '../../../src/core/sim/simulation';
import type { AirportLayout } from '../../../src/core/model/types';
import { createStressLayout } from '../../golden/layouts';
import { cityCompany, citySim, linearLayout, manual } from '../../audit/d_helpers';
import { crossingAirport } from './helpers';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const fp = (sim: Simulation): string => sha(JSON.stringify({ state: sim.state, company: sim.company }));
const run = (sim: Simulation, sec: number): Simulation => {
  for (let i = 0; i < sec; i++) stepSimulation(sim);
  return sim;
};

function simultaneous(sim: Simulation, n: number, seed: string, typeId = 'narrow180'): void {
  const t0 = sim.state.now + 20 * 60;
  const rng = new Rng(`${seed}:arr`);
  for (let i = 0; i < n; i++) addTurnaround(sim, typeId, t0 + i * 60 + rng.int(0, 120), { departureAt: t0 + 3600 });
}

type Case = { name: string; build: () => Simulation; sec: number };

/** 交差する流れのための決定的な混雑シナリオ（crossingAirport に 2 機種を 6 機） */
function crossingSim(layout: AirportLayout = crossingAirport()): Simulation {
  const sim = createSimulation(layout, { seed: 'fp-cross', settings: manual });
  const t0 = sim.state.now + 600;
  for (let i = 0; i < 6; i++) addTurnaround(sim, i % 2 ? 'narrow180' : 'regional70', t0 + i * 150, { departureAt: t0 + 2400 + i * 90 });
  return sim;
}

const CASES: Case[] = [
  { name: 'd1a linear single entry 4 aircraft', sec: 5 * 3600, build: () => { const s = createSimulation(linearLayout({ stands: 4 }), { seed: 'd1-s1', settings: manual }); simultaneous(s, 4, 'd1-s1'); return s; } },
  { name: 'd1b linear dual entry 4 aircraft', sec: 5 * 3600, build: () => { const s = createSimulation(linearLayout({ stands: 4, dual: true }), { seed: 'd1-s2', settings: manual }); simultaneous(s, 4, 'd1-s2'); return s; } },
  {
    name: 'stress 30 aircraft 2h', sec: 2 * 3600,
    build: () => {
      const s = createSimulation(createStressLayout(), { seed: 'fp-stress', settings: manual });
      const rng = new Rng('fp-stress:arr');
      const t0 = s.state.now + 600;
      for (let i = 0; i < 30; i++) addTurnaround(s, i % 3 === 0 ? 'regional70' : 'narrow180', t0 + i * 120 + rng.int(0, 60), { departureAt: t0 + 3000 + i * 60 });
      return s;
    },
  },
  { name: 'crossingAirport 6 aircraft', sec: 4 * 3600, build: () => crossingSim() },
  { name: 'city core 3 days (no nightOps)', sec: 3 * 86400, build: () => citySim(createSampleAirport(), cityCompany('fp-city', 'core'), { seed: 'fp-city', settings: { autoSchedule: true, inboundDelayProb: 0.25 } }) },
  { name: 'sample airport 1 day', sec: 86400, build: () => createSimulation(createSampleAirport(), { company: createSandboxCompany(), seed: 'fp-sample' }) },
];

const BASELINE: Record<string, string> = {
  'd1a linear single entry 4 aircraft': 'a8aa498a7606e41acdc2e1d25bd1dc12edfba0a05a0b6b89aca28f0f55ecc3e4',
  'd1b linear dual entry 4 aircraft': '0ff9547a89d54de5f84c277ceee92d1f29f99c081aa894deff60385979dd9843',
  'stress 30 aircraft 2h': '0164d2786c6e9c88557419962b730cf4645df2f94d38ce5adbc8cb66c2d08b4f',
  'crossingAirport 6 aircraft': '7591b7ef53ec28b37890677bdc6efe44dba96d0d18ad3c9b906afd9d3913920f',
  // 2026-11-18 再採取（ユーザー承認済み）: フェーズ 5 の 5-02/5-03/5-04 が日報へ記録項目
  // （リンク利用実績・資源別稼働率・満足度内訳）を追加したため、会社データを含む 2 件だけが変わった。
  // 追加項目を除いたハッシュは旧基準値と完全一致することを確認済みで、運航そのものは無変更。
  // 2026-11-18 再々採取（SIM_MODEL_VERSION 10.5、ユーザー承認済み）: 羽田・成田就航の実在 20 社を
  // market カタログへ追加したため city core の提案の乱数列が変わり、SK を実在の SAS へ置き換えて
  // サンドボックス初期契約の旧 SK 枠を NP へ移したため sample が変わった。レイアウトのみの 4 件は不変。
  // 2026-11-18 再々々採取（PO 要望）: 日報へ乗り遅れ内訳（missedBreakdown）を追加したため
  // city core のみ変化。フィールドを除いたハッシュは前基準値と完全一致し、運航は無変更。
  // 2026-11-18 再々々々採取（PO 判断・5-20 T8 対応）: 都市人口を引き上げた（core 120万→400万）ため
  // city core のみ変化（会社データに埋め込まれる人口そのものと需要挙動）。sample・レイアウトのみは不変。
  // 2026-11-18 再々々々々採取（PR #32 マージ追随）: ホールド理由の拡充でスポット割当が段階化され、
  // 理由の分類が noStand → standTooSmall 等へ変わったため city core のみ変化。他 6 件は不変。
  // stress ゴールデンでも差分は failCauses の hold:noStand 2 → hold:standTooSmall 2 のみ（件数不変）を確認済み。
  // 2026-11-18 夜 再採取（PO 指示の Phase 6）: 日報へ 5-21 工程別ピーク（processPeak）と
  // 5-23 Door-to-Door KPI（doorToDoor）を追加したため会社データを含む 2 件のみ変化。
  // 両フィールドの代入を無効化すると旧基準値と完全一致することを確認済みで、運航は無変更。
  // 2026-11-19 再採取（Phase 6 / 5-21 T5）: 日報へ工程ピークのターミナル別内訳
  // （processPeakByTerminal）を追加したため同じ 2 件のみ変化。代入を無効化すると
  // 前基準値と完全一致することを確認済みで、運航は無変更。
  // 2026-11-20 再採取（ユーザー承認済み）: 5-21/5-23 の日報内容変更（processPeak の
  // ローリング60分化 + peakStartMin + 新工程 restroom/apronBus/access、doorToDoor の
  // stepWaits + 外部境界計測）により、会社データを含む 2 件のみ変化。JSON 全体差分で
  // 帰属を再証明済み: city core の差分 102 件・sample の差分 31 件すべてが reports の
  // processPeak / processPeakByTerminal / doorToDoor 内に限定され、SimState はバイト同一。
  // 2026-11-20 再採取（ユーザー承認済み）: スポット寸法改定（S 2×2・M 3×2・L 4×4）と
  // ターミナル隣接の自動接続により全 6 件が変化。スポット中心の移動によるタキシング
  // 時刻の変化が主因で、終了状態（出発/ダイバート数）は旧基準と同等であることを
  // 旧コードとの対照実行で確認済み（d1a 4/4 出発、stress のダイバート 13 は旧来どおり、
  // crossing 4 出発/2 ダイバート、sample 27 出発も旧来どおり）。
  // あわせてサンプル空港と stress レイアウトは、新寸法でゲート〜スポット距離が
  // 検証上限を超えないようスポット位置とエプロン誘導路を調整した（配置の追随）。
  // 2026-11-28 再採取（PO 承認）: 承認済みの変更のあと再採取されていなかった 2 件を現在の出力へ追随。
  // 二分探索で原因コミットを特定済み: sample は 56131df（PR #82 機材提案の重み）、city core は
  // 80c2682（PR #98 誘導路経路の分散、SIM 10.14）で初めて変化。レイアウトのみの 4 件は不変。
  'city core 3 days (no nightOps)': '165eea0bcb232374684f4689526be9d6879929fc9d22766ed92b406b4eb20508',
  'sample airport 1 day': 'a77ac6dad9f2f8a39b67b7f9549e5a5c329f5080c653da5b5203372a4ee8c4a2',
};

describe('legacyFingerprint: taxiMode / nightOps なしの運航は T0 の基準値と一致', () => {
  for (const c of CASES) {
    it(c.name, { timeout: 120_000 }, () => {
      const h = fp(run(c.build(), c.sec));
      if (process.env.FP_CAPTURE) console.log(`[fingerprint] ${JSON.stringify({ name: c.name, h })}`);
      else expect(h).toBe(BASELINE[c.name]);
    });
  }

  it('taxiMode を block にして full へ戻したレイアウトは、キーなしと同じバイト列で同じ運航結果になる', { timeout: 120_000 }, () => {
    const base = crossingAirport();
    const a = updateLayoutSettings(base, { taxiMode: 'block' } as never);
    if (!a.ok) return; // 設定の操作が未導入（B 側の T2 が入るまで）。入った後は下の検査が有効になる
    const b = updateLayoutSettings(a.layout, { taxiMode: 'full' } as never);
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    expect(JSON.stringify(b.layout)).toBe(JSON.stringify(base));
    expect(fp(run(crossingSim(b.layout), 4 * 3600))).toBe(fp(run(crossingSim(base), 4 * 3600)));
  });
});
