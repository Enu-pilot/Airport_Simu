import { Rng, seedFromString } from '../rng';
import { compareIds } from '../model/ids';
import { linkWalkLengthM, terminalLinkCapacityPerHour, WALK_SPEED_MPS, type AreaNode } from '../terminal/model';
import { findPaxRoute, linkBetween } from '../terminal/route';
import { complexKeyOfLayout, terminalServiceComplexes } from '../terminal/serviceComplex';
import { areaServerCount, serviceSecPerPax } from '../terminal/capacity';
import { resolveType } from './aircraftTypes';
import { demandFactorAt } from './disruptions';
import { arrivalBags, bagGroupVersion, checkInBags, collectBags, groupBagsOnBelt, reconcileDepartureBags, transferArrivalBags } from './baggage';
import { boardingAllowed } from './ground';
import { applyBusArrival, applyBusDeparture, pickBusGate, stepBusBoarding } from './apronBus';
import { BUS_EXTRA_LEAD_MIN, BUS_GATE_SEC_PER_PAX, BUS_MIN_WINDOW_SEC } from './busRules';
import { completeAggregateService, completeLoungeStay, noteLoungeStayStart, planAggregateLoungeVisit, planAggregateShopVisit } from './serviceAggregate';
import { isLoungeEligible, loungeSeats } from '../terminal/serviceProfile';
import { boardingProfile } from '../model/boardingBridge';
import { facilityTiles } from '../layout/footprint';
import { TILE_M } from '../geometry/frames';
import { sortedValues } from '../model/ids';
import { BALANCE } from '../economy/balance';
import { onPaxDeplaned, onPaxMissed, onShopDone, onTransferMissed } from '../economy/ops';
import { accessArrival, accessDeparture } from '../access/runtime';
import { recordLinkUsage, unrecordLinkUsage } from './linkUsage';
import { recordPortalPassage } from './portalUsage';
import { isProcessStep, markProcessQueueJoin, recordProcessStart } from './processStats';
import { recordJourneyFinish, recordJourneyStart, recordJourneyStepFreeMiss } from './journeyStats';
import { isRoutePending, markRoutePending, recordMissBreakdown, type MissBottleneck } from './missBreakdown';
import { notePaxScale, paxDetailStart } from './perfStats';
import type { Simulation } from './simulation';
import {
  EVENT_LOG_LIMIT,
  PAX_FINAL_STATES,
  type FacilityRuntime,
  type Flight,
  type FlightPax,
  type MissReason,
  type PaxGroup,
  type PaxStep,
  type SimState,
} from './types';

/**
 * ターミナル内の旅客流動（docs/12_passenger_rules.md）。
 *
 * 旅客は 1〜5 人のグループ単位で計算する（業務計算）。描画はグループを代表点として表示するだけで、
 * 状態には影響しない。施設は窓口数（サーバー数）と1人あたりの処理時間を持つ待ち行列で、
 * 同時に処理できるのは窓口数のグループまで。
 */

// ---------------------------------------------------------------- 定数（ゲーム用の仮の値）

/** 出発便の旅客を生成する時刻（出発予定の何秒前か） */
export const PAX_GENERATE_LEAD_SEC = 3 * 3600;
/** 空港到着時刻の分布（出発予定の何分前か）: 三角分布 [最早, 最頻, 最遅] */
export const PAX_ARRIVAL_MIN = { earliest: 150, mode: 90, latest: 45 };
/** フェーズ 4 §4.4: 国際の出発旅客は早く来て長く滞在する */
export const PAX_ARRIVAL_MIN_INTL = { earliest: 240, mode: 150, latest: 75 };

/**
 * 規模ステージ（PAX-3: 来港分布の規模連動）。格（tier）を 3 段階に丸めたもので、
 * 大規模な空港ほど旅客が早く来ることを生成パラメータに反映するための軸。
 * S は従来値と完全に同一に保ち、小規模空港の運航結果を変えない。
 */
export type PaxScaleStage = 'S' | 'M' | 'L';

/** 格 → 規模ステージ（S: 0〜2、M: 3〜4、L: 5〜7） */
export function paxScaleStageOfTier(tier: number): PaxScaleStage {
  return tier <= 2 ? 'S' : tier <= 4 ? 'M' : 'L';
}

/**
 * この運航の規模ステージ。格は会社の目標（goals）から読む（tier は日次締めでのみ
 * 変わるため運航中は安定する）。会社のない経路（シナリオ等）は S 固定。
 */
export function paxScaleStage(sim: Simulation): PaxScaleStage {
  return paxScaleStageOfTier(sim.company?.goals?.tier ?? 0);
}

export interface PaxArrivalDist {
  earliest: number;
  mode: number;
  latest: number;
}

/** 来港分布表（ステージ × 国内/国際、単位は分、[最早, 最頻, 最遅] の三角分布） */
export const PAX_ARRIVAL_TABLE: Record<PaxScaleStage, { domestic: PaxArrivalDist; international: PaxArrivalDist }> = {
  S: { domestic: PAX_ARRIVAL_MIN, international: PAX_ARRIVAL_MIN_INTL },
  M: { domestic: { earliest: 180, mode: 105, latest: 50 }, international: { earliest: 270, mode: 165, latest: 80 } },
  L: { domestic: { earliest: 210, mode: 120, latest: 55 }, international: { earliest: 300, mode: 180, latest: 90 } },
};

/**
 * ステージ別の生成リード（秒）。M/L は国際の earliest + 30 分で、生成時点で出現時刻が
 * 過去になる（分布の左裾が潰れる）ことがない。S は従来どおり 3 時間。
 */
export const PAX_GENERATE_LEAD_SEC_BY_STAGE: Record<PaxScaleStage, number> = {
  S: PAX_GENERATE_LEAD_SEC,
  M: (PAX_ARRIVAL_TABLE.M.international.earliest + 30) * 60,
  L: (PAX_ARRIVAL_TABLE.L.international.earliest + 30) * 60,
};

/** この運航の生成リード（秒） */
export function paxGenerateLeadSec(sim: Simulation): number {
  return PAX_GENERATE_LEAD_SEC_BY_STAGE[paxScaleStage(sim)];
}

export interface LoungeDwellDist {
  min: number;
  mode: number;
  max: number;
}

/**
 * ラウンジ滞在希望時間の分布（分、[最小, 最頻, 最大] の三角分布。PAX-4）。
 * S/M は共通で、L は最頻 +15 分・最大 +30 分（設計書の国際 L の例 [30, 75, 150] 分に倣い、
 * 国内も同じずらし方を適用する）。実際の滞在は min(希望, 搭乗開始までの余裕)。
 */
export const LOUNGE_DWELL_MIN_TABLE: Record<PaxScaleStage, { domestic: LoungeDwellDist; international: LoungeDwellDist }> = {
  S: { domestic: { min: 20, mode: 45, max: 90 }, international: { min: 30, mode: 60, max: 120 } },
  M: { domestic: { min: 20, mode: 45, max: 90 }, international: { min: 30, mode: 60, max: 120 } },
  L: { domestic: { min: 20, mode: 60, max: 120 }, international: { min: 30, mode: 75, max: 150 } },
};

/** ラウンジ滞在希望時間（秒）を分布から引く（グループの便の国内/国際と規模ステージで決まる） */
export function drawLoungeDwellSec(sim: Simulation, g: PaxGroup): number {
  const f = sim.state.flights[g.flightId]!;
  const d = LOUNGE_DWELL_MIN_TABLE[paxScaleStage(sim)][f.routeType === 'international' ? 'international' : 'domestic'];
  return withRng(sim.state, (rng) => Math.round(triangular(rng.next(), d.min, d.mode, d.max) * 60));
}
export const LOAD_FACTOR = { min: 0.65, max: 0.9 };
export const MAX_GROUP_SIZE = 5;
const STEP_FREE_GROUP_RATE = 0.05;
/** 1人あたり手荷物を預ける確率 */
export const BAG_PROB = 0.5;
/** 手荷物のない旅客がチェックインカウンターに寄る確率（残りはオンラインチェックイン） */
export const COUNTER_WITHOUT_BAGS_PROB = 0.3;
export const RESTROOM_PROB = 0.3;
export const RESTROOM_SEC = 180;
/** 搭乗開始（出発予定の何分前か）と搭乗締切 */
export const BOARDING_LEAD_MIN = { S: 20, M: 30, L: 40 } as const;
/** 出発見積りが現在よりこの秒数を超えて先なら「異常に先の見積り」として扱い、搭乗開始の詰まりを防ぐ */
export const STUCK_ESTIMATE_SEC = 3 * 3600;
export const DEADLINE_BEFORE_SEC = 10 * 60;
/** 搭乗開始から締切までの最低時間（機体の到着が遅れた場合に締切を後ろへずらす） */
export const MIN_BOARDING_WINDOW_SEC = 15 * 60;
/** 搭乗/降機速度は搭乗橋（PBB）の型式から決まる（core/model/boardingBridge の boardingProfile。
 * 従来定数（橋 3 秒/人・20 人/分、タラップ 5 秒/人・12 人/分）は tunnel1 / タラップ値として
 * PBB_TYPES と boardingBridge 側に移した。互換合成により既存レイアウトの結果は不変） */
/** 手荷物の受け取り時間 */
export const PICKUP_SEC = 90;
export const PAX_RETRY_SEC = 30;

export function emptyFlightPax(): FlightPax {
  return {
    booked: 0,
    generated: false,
    boarded: 0,
    missed: 0,
    boarding: 'notStarted',
    boardingOpenedAt: null,
    deadline: null,
    gateId: null,
    deplaned: 0,
    exited: 0,
    deplaneRemaining: 0,
    deplaneAcc: 0,
    claimAreaId: null,
    bagsReadyAt: null,
  };
}

// ---------------------------------------------------------------- 補助

function withRng<T>(state: SimState, fn: (rng: Rng) => T): T {
  const rng = new Rng(state.rng);
  const v = fn(rng);
  state.rng = rng.state();
  return v;
}

function nextId(state: SimState, prefix: string): string {
  const n = (state.counters[prefix] ?? 0) + 1;
  state.counters[prefix] = n;
  return `${prefix}_${n}`;
}

function needsStepFreeRoute(seed: string, groupId: string): boolean {
  // Use a separate per-group stream so this feature does not shift operational RNG results.
  return new Rng(`${seed}:step-free:${groupId}`).next() < STEP_FREE_GROUP_RATE;
}

function log(state: SimState, e: SimState['events'][number]): void {
  state.events.push(e);
  if (state.events.length > EVENT_LOG_LIMIT) state.events.splice(0, state.events.length - EVENT_LOG_LIMIT);
}

function facility(state: SimState, key: string): FacilityRuntime {
  const f = state.facilities[key];
  if (f) return f;
  const created: FacilityRuntime = { queue: [], inService: [], served: 0, waitTotal: 0, maxQueue: 0 };
  state.facilities[key] = created;
  // キー集合が変わったので、ソート済みキー一覧のキャッシュを捨てる（下記）
  facilityKeysCache.delete(state.facilities);
  return created;
}

/**
 * stepFacility 用の施設キー一覧（ソート済み）のキャッシュ。
 * state.facilities のキー集合は facility() で新規作成されたときにだけ変わり、
 * その場でキャッシュを捨てるため、毎 tick の Object.keys + sort を省略しても
 * 並び・対象は従来と同一になる（性能改善計画 第3弾-3）。
 */
const facilityKeysCache = new WeakMap<Record<string, FacilityRuntime>, string[]>();
function sortedFacilityKeys(facilities: Record<string, FacilityRuntime>): string[] {
  let keys = facilityKeysCache.get(facilities);
  if (!keys) {
    keys = Object.keys(facilities).sort();
    facilityKeysCache.set(facilities, keys);
  }
  return keys;
}

const isClosed = (state: SimState, areaId: string) => state.closedAreas.includes(areaId);

/** 施設の窓口数（閉鎖中は 0） */
export function serversOf(sim: Simulation, key: string): number {
  // 故障・閉鎖中のゲートでは搭乗の処理をしない（sim/disruptions.ts）
  if (key.startsWith('gate:')) return sim.state.closures.gates.includes(key.slice('gate:'.length)) ? 0 : 1;
  const a = sim.ctx.layout.terminalAreas[key];
  if (!a || isClosed(sim.state, key)) return 0;
  // ラウンジは窓口ではなく席が収容の単位（serviceProfile の能力定義と同じ）
  if (a.kind === 'lounge') return loungeSeats(a.props);
  return areaServerCount(a.props);
}

function perPaxSec(sim: Simulation, key: string): number {
  const a = sim.ctx.layout.terminalAreas[key];
  if (!a) return 0;
  if (a.kind === 'restroom') return RESTROOM_SEC / 2;
  if (a.kind === 'shop') return BALANCE.retail.shopSec / 3;
  if (a.kind === 'restaurant') return BALANCE.retail.restaurantSec / 3;
  return serviceSecPerPax(a.kind, a.props);
}

/** 待ち行列の見込み待ち時間（秒） */
function expectedWait(sim: Simulation, key: string): number {
  const servers = serversOf(sim, key);
  if (servers <= 0) return Infinity;
  const f = sim.state.facilities[key];
  const queued = (f?.queue ?? []).reduce((s, id) => s + (sim.state.paxGroups[id]?.count ?? 0), 0);
  return (queued * perPaxSec(sim, key)) / servers;
}

const STEP_KIND: Partial<Record<PaxStep, AreaNode['kind']>> = {
  checkIn: 'checkIn',
  security: 'security',
  restroom: 'restroom',
  claim: 'baggageClaim',
  exit: 'exit',
  emigration: 'emigration',
  immigration: 'immigration',
  customs: 'customs',
  transferSecurity: 'transferSecurity',
};

/**
 * ctx から決まる定数のキャッシュ（PERF4-6: 実規模計測で見つけた小粒削減）。
 * リモート指定スタンドの有無と複数ターミナルかは ctx（シミュレーション中は不変）だけの
 * 関数だが、従来は便ごと・tick ごとに全スタンド走査で再計算していた。値は不変なので
 * ctx 単位でメモ化しても結果は変わらない。
 */
const ctxConstStore = new WeakMap<object, { remoteExists: boolean; multiTerminal: boolean }>();

function ctxConsts(ctx: Simulation['ctx']): { remoteExists: boolean; multiTerminal: boolean } {
  let c = ctxConstStore.get(ctx);
  if (!c) {
    c = {
      remoteExists: Object.values(ctx.layout.stands).some((stand) => stand.remoteBoarding !== undefined),
      multiTerminal: Object.keys(ctx.terminal.byTerminal).length > 1,
    };
    ctxConstStore.set(ctx, c);
  }
  return c;
}

function boardingLeadSec(sim: Simulation, f: Flight): number {
  const ac = sim.state.aircraft[f.aircraftId]!;
  // バス扱いの便は、バスの移動・乗降の分だけ早く搭乗を始める。国際は搭乗開始が 15 分早い（フェーズ 4 §4.4）
  return BOARDING_LEAD_MIN[resolveType(sim.ctx.types, ac.typeId).size] * 60 + (f.pax.bus ? BUS_EXTRA_LEAD_MIN * 60 : 0) + (f.routeType === 'international' ? 15 * 60 : 0);
}

/** ゲート×機体の搭乗プロファイル（機能H: PBB の型式・デッキ・シル高から決まる。従来の hasBridge の置き換え） */
function gateProfile(sim: Simulation, gateId: string | null, typeId: string) {
  return boardingProfile(sim.ctx.layout, gateId, resolveType(sim.ctx.types, typeId));
}

// ---------------------------------------------------------------- 1ティック

export function stepPassengers(sim: Simulation): void {
  const { state } = sim;
  // サブフェーズ計測（PERF4-0）: 有効化時のみ時刻を読む。無効時は pd = null で追加コストなし
  const pd = paxDetailStart();
  // 便・グループは ID の発行順に挿入されるため、Object の列挙順がそのまま決定的な処理順になる
  for (const f of Object.values(state.flights)) {
    if (f.cargo) continue; // 貨物便（5-12）は旅客を生成しない
    if (f.pax.boarding === 'closed' && f.direction === 'departure') continue;
    if (f.direction === 'arrival' && f.pax.generated && f.pax.deplaneRemaining <= 0) continue;
    if (f.direction === 'departure') stepDepartureFlight(sim, f);
    else stepArrivalFlight(sim, f);
  }
  pd?.mark('flight');
  if (paxEventMode) {
    stepPaxEventPhases(sim, pd);
    return;
  }
  promotePendingPax(sim);
  const idx = paxScan(state);
  const occupancy = occupancyOf(state, idx.scan);
  pd?.mark('occupancy');
  const scanCount = idx.scan.length;
  for (const id of idx.scan) stepGroup(sim, state.paxGroups[id]!, occupancy);
  // 終了したグループを処理対象から外す（台帳の activePax も従来どおり同じ条件で落とす）
  idx.scan = idx.scan.filter((id) => !isPaxFinal(state.paxGroups[id]!.state));
  state.activePax = dropFinalPax(state, state.activePax);
  pd?.mark('groups');
  if (facilityEventMode) stepFacilitiesEvent(sim);
  else stepFacilitiesFull(sim);
  pd?.finish('facility');
  notePaxScale({ paxScan: scanCount, paxPending: idx.pending.length });
}

/** 施設フェーズ（全施設走査）。PERF4-2 のイベント経路と切り替えるため関数に切り出す */
function stepFacilitiesFull(sim: Simulation): void {
  for (const key of sortedFacilityKeys(sim.state.facilities)) stepFacility(sim, key);
}

/** エリアごとの滞在人数（歩行中は出発側のエリアに数える） */
export function areaOccupancy(state: SimState): Map<string, number> {
  // PERF4-3: 増分マップの写し（実行時状態が無い場合は従来どおり全構築）
  const rt = paxEventStore.get(state);
  if (rt) return new Map(rt.occ);
  return occupancyOf(state, state.activePax);
}

function occupancyOf(state: SimState, ids: readonly string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const id of ids) {
    const g = state.paxGroups[id]!;
    if (g.area && !PAX_FINAL_STATES.includes(g.state)) m.set(g.area, (m.get(g.area) ?? 0) + g.count);
  }
  return m;
}

// ---------------------------------------------------------------- 出発便

function stepDepartureFlight(sim: Simulation, f: Flight): void {
  const { state, ctx } = sim;
  const p = f.pax;
  const ac = state.aircraft[f.aircraftId]!;

  if (f.status === 'cancelled') {
    if (p.boarding !== 'closed') closeBoarding(sim, f, 'cancelled');
    return;
  }
  // 性能改善 第8弾: スポット到着前・旅客生成前・搭乗未開始で、計画ゲートが決定済み（または計画スポットがなく決める対象外）の出発便は、
  // 以下のどの分岐も状態を変えない（計画ゲートの決定は !p.gateId かつ計画スポットあり、旅客生成は生成リード到来後、
  // ゲートの付け替え・バス搭乗はスポット到着後、搭乗開始は駐機中のみ）。翌日分の出発便が大半を占める深夜の走査を軽くする。結果は同一
  if (
    !ac.standId && p.boarding === 'notStarted' && !p.generated && ac.state !== 'turnaround' && ac.state !== 'readyForPushback'
    && (p.gateId || !f.plannedStandId) && state.now < f.scheduled - paxGenerateLeadSec(sim)
  ) return;
  const prospectiveStandId = ac.standId ?? f.plannedStandId;
  const prospectiveStandInfo = prospectiveStandId ? ctx.stands[prospectiveStandId] : undefined;
  const explicitRemoteConfiguration = !!prospectiveStandInfo && !prospectiveStandInfo.contact && ctx.layout.stands[prospectiveStandId!]?.remoteBoarding !== undefined;
  const cc = ctxConsts(ctx);
  const requiresTerminalAssignment = cc.multiTerminal || explicitRemoteConfiguration || (!ac.standId && cc.remoteExists);
  // A planned stand gives us a stable terminal/gate early enough to start passenger
  // processing on time. Invalid explicit remote mappings deliberately remain unset.
  if (!ac.standId && prospectiveStandInfo && requiresTerminalAssignment && !p.gateId) {
    const layoutStand = ctx.layout.stands[prospectiveStandInfo.id];
    const plannedGateId = prospectiveStandInfo.contact
      ? ctx.standGate[prospectiveStandInfo.id] ?? null
      : pickBusGate(sim, f, 'boarding', prospectiveStandInfo.id);
    const gate = plannedGateId ? ctx.terminal.gates[plannedGateId] : undefined;
    const validPlannedGate = !!gate?.terminalId && !!gate.boarding && !state.closures.gates.includes(plannedGateId!);
    const explicitBusGateValid = layoutStand?.remoteBoarding !== 'bus' || (validPlannedGate && ctx.busGates.includes(plannedGateId!));
    if (validPlannedGate && explicitBusGateValid) p.gateId = plannedGateId;
  }
  const hasStableTerminal = !!p.gateId && !!ctx.terminal.gates[p.gateId]?.terminalId;
  // Keep the legacy single-terminal order when no planned gate is available.
  if ((!requiresTerminalAssignment || hasStableTerminal) && !p.generated && state.now >= f.scheduled - paxGenerateLeadSec(sim)) generateDeparturePax(sim, f);
  // 搭乗ゲートは機体のスポットで決まる
  if (ac.standId && p.boarding !== 'closed') {
    const previousGateId = p.gateId;
    p.gateId = ctx.standGate[ac.standId] ?? null;
    // バスゲートがある運航: ゲートのないスポットの便はバスゲートで搭乗し、ランプバスで運ぶ（sim/apronBus.ts）
    if (state.bus || explicitRemoteConfiguration) applyBusDeparture(sim, f, ac);
    // 付け直すのは「別のゲートへ変わった」ときだけ。最初の割当（null → ゲート）では付け直さない: 通常の運航の旅客の動きを
    // 従来と同じに保つため。バスゲートの一時閉鎖は、生成後のゲート固定（apronBus）と stranded の復帰で扱う（1-07 / P-1）
    if (p.generated && previousGateId && p.gateId && previousGateId !== p.gateId) reconcileDepartureGate(sim, f, p.gateId);
  }
  // 複数ターミナルでは、ゲート所属先が確定してから旅客を作る。
  // 単一ターミナル空港では従来どおり、便の生成時刻に旅客を作る。
  if (requiresTerminalAssignment && !p.generated && ac.standId && state.now >= f.scheduled - paxGenerateLeadSec(sim)) {
    generateDeparturePax(sim, f);
  }

  if (p.boarding === 'notStarted') {
    const atStand = ac.state === 'turnaround' || ac.state === 'readyForPushback';
    // 見積りが異常に先（夜間待機の遅延を持ち越し便が引き継いだ等）だと、搭乗開始が翌日になって
    // 整備済みの機体が永遠に出発できない。予定を過ぎ・整備が終わり・夜間待機の指定もない便は今から搭乗を始める
    const overdueReady = !f.nightHold && state.now >= f.scheduled && f.estimated - state.now > STUCK_ESTIMATE_SEC;
    // 降機・清掃・ケータリング・給油・点検が終わるまで搭乗を始めない
    if (atStand && boardingAllowed(state, ac.id) && (state.now >= f.estimated - boardingLeadSec(sim, f) || overdueReady)) {
      p.boarding = 'open';
      p.boardingOpenedAt = state.now;
      log(state, { t: state.now, kind: 'boardingOpen', aircraftId: ac.id, note: f.number });
    }
  }
  if (p.boarding === 'open') {
    p.deadline = Math.max(f.estimated - DEADLINE_BEFORE_SEC, p.boardingOpenedAt! + (p.bus ? BUS_MIN_WINDOW_SEC : MIN_BOARDING_WINDOW_SEC));
    if (p.bus) {
      stepBusBoarding(sim, f, closeBoarding);
      return;
    }
    // 搭乗処理中は締め切らない（ただし故障中のゲートは処理が進まないので締め切る）
    const gateClosed = !!p.gateId && state.closures.gates.includes(p.gateId);
    const gateBusy =
      p.gateId && !gateClosed ? (state.facilities[`gate:${p.gateId}`]?.queue.length ?? 0) + (state.facilities[`gate:${p.gateId}`]?.inService.length ?? 0) > 0 : false;
    // イベント経路では allResolved をグループ構成の版数で dirty 化する（PERF4-1。結果は同一）
    const allResolved = paxEventMode
      ? allResolvedCached(sim, f)
      : p.generated && groupsOf(state, f.id).every((g) => PAX_FINAL_STATES.includes(g.state));
    if ((state.now >= p.deadline && !gateBusy) || allResolved) closeBoarding(sim, f, null);
  }
}

/**
 * 未出現グループの pending 分離（PAX-2）。
 *
 * 生成済みだが出現時刻（appearAt）前の出発グループは、出現まで毎 tick の処理が
 * 時刻比較だけで終わる。それでも処理対象に入れたままだと、生成リードを長くするほど
 * 走査コストだけが増えるため、出現までは待機リスト（pending）で持ち、出現した tick の
 * グループ処理の前に走査リスト（scan）へ戻す。戻す位置は発行順（ID の番号順）で、
 * 従来の処理順と 1 つも変わらないようにする（乱数消費順・行列順を変えない）。
 *
 * state.activePax は「終了していない全グループの台帳」として従来どおり維持する
 * （保存形式・状態フィンガープリント・不変条件の前提を変えないため）。分離するのは
 * stepPassengers が毎 tick 走査する対象だけで、そのための索引を SimState の外
 * （WeakMap）に置く（journeyStats と同じ方針）。復元された状態ではストアが無いので、
 * 初回アクセス時に activePax と各グループの状態から再構築する。再構築の分類は
 * 「toAirport かつ appearAt が未来 → pending、それ以外 → scan」で、アクセス遅延で
 * appearAt が未来に戻ったグループが pending に振り分けられても、出現までは従来も
 * 無処理（時刻比較で return）なので結果は変わらない。
 */
interface PaxScanIndex {
  /** 出現待ちの出発グループ（発行順） */
  pending: string[];
  /** 毎 tick の処理対象（発行順） */
  scan: string[];
}

const paxScanStore = new WeakMap<SimState, PaxScanIndex>();

function paxScan(state: SimState): PaxScanIndex {
  let idx = paxScanStore.get(state);
  if (!idx) {
    const pending: string[] = [];
    const scan: string[] = [];
    for (const id of state.activePax) {
      const g = state.paxGroups[id];
      if (g && g.state === 'toAirport' && g.appearAt > state.now) pending.push(id);
      else scan.push(id);
    }
    idx = { pending, scan };
    paxScanStore.set(state, idx);
  }
  return idx;
}

/** テスト・診断用: 現在の待機リスト（コピー） */
export function pendingPaxOf(state: SimState): string[] {
  return [...paxScan(state).pending];
}

const paxSeq = (id: string): number => Number(id.slice(id.indexOf('_') + 1));

/**
 * 出現時刻に達した待機グループを走査リストへ戻す（stepPassengers の便処理の後・
 * グループ処理の前に呼ぶ）。生成と同じ tick に出現するグループもここで戻るため、
 * 従来と処理される tick・順序は変わらない。終了済みのグループは待機から落とす
 * （締切・欠航で pending のまま乗り遅れになった分）。
 */
function promotePendingPax(sim: Simulation): void {
  const { state } = sim;
  const idx = paxScan(state);
  if (idx.pending.length === 0) return;
  const due: string[] = [];
  const keep: string[] = [];
  for (const id of idx.pending) {
    const g = state.paxGroups[id];
    if (!g || PAX_FINAL_STATES.includes(g.state)) continue;
    if (g.state === 'toAirport' && state.now >= g.appearAt) due.push(id);
    else keep.push(id);
  }
  idx.pending = keep;
  if (due.length === 0) return;
  // due は発行順（ID 番号の昇順）で集まるのが原則だが、イベント経路から pending へ
  // 戻されたグループが混ざると順序が崩れうるため、マージ前に番号順へ整える（PERF4-1）
  due.sort((a, b) => paxSeq(a) - paxSeq(b));
  // scan も due も発行順（ID 番号の昇順）なので、番号順を保ったままマージする
  const act = idx.scan;
  const merged: string[] = [];
  let i = 0;
  let j = 0;
  while (i < act.length && j < due.length) {
    if (paxSeq(act[i]!) < paxSeq(due[j]!)) merged.push(act[i++]!);
    else merged.push(due[j++]!);
  }
  while (i < act.length) merged.push(act[i++]!);
  while (j < due.length) merged.push(due[j++]!);
  idx.scan = merged;
}

function registerGroup(state: SimState, g: PaxGroup): void {
  // 走査索引の初期化（復元状態の再構築）は、このグループを登録する前に済ませる
  const idx = paxScan(state);
  const rt = paxEventRuntime(state); // 占有の初期構築が新規グループを含まないよう先に用意する
  state.paxGroups[g.id] = g;
  state.activePax.push(g.id);
  if (g.area && !PAX_FINAL_STATES.includes(g.state)) {
    rt.occ.set(g.area, (rt.occ.get(g.area) ?? 0) + g.count);
    rt.occCounted.add(g.id);
  }
  bumpFlightPax(state, g.flightId);
  // 出現が未来の出発グループだけを待機させる。到着・乗継と、出現時刻を過ぎた出発は
  // 即座に走査対象へ（この tick のグループ処理で扱われる）
  if (g.state === 'toAirport' && g.appearAt > state.now) idx.pending.push(g.id);
  else idx.scan.push(g.id);
  (state.flightPax[g.flightId] ??= []).push(g.id);
  // 5-23: 外部境界の起点（アクセス遅延で appearAt がずれる前の出現時刻）をサイドストアへ
  recordJourneyStart(state, g.id, g.appearAt);
}

function groupsOf(state: SimState, flightId: string): PaxGroup[] {
  return (state.flightPax[flightId] ?? []).map((id) => state.paxGroups[id]!);
}

// ---------------------------------------------------------------- イベント駆動化（性能改善 第4弾 PERF4-1）

/**
 * 旅客処理のイベント駆動化（perf4-design.md §3）。
 *
 * タイマー型・外部イベント型の状態にあるグループは、毎 tick の stepGroup が
 * 「waitSec++ と時刻比較」しかしない。そこで、それらのグループを走査リスト
 * （paxScan の scan）から外して睡眠索引に移し、次のいずれかまで起こさない:
 * - タイマー到来（wakeAt <= now）: retryAt / serviceUntil / リンク待ちの retryAt
 * - 外部からの変更: 登録時の署名（状態・タイマー・所属施設・ターミナル等）が
 *   変わっていたら、その tick のグループフェーズで stepGroup を実行する
 * 施設フェーズ・バス・アクセス等の外部遷移はすべて署名の変化として検出される。
 *
 * 結果不変の要点:
 * - waitSec は睡眠中も毎 tick の検証パスで +1 する（スリープ先の状態が従来
 *   stepGroup で waitSec++ する状態のときだけ）。tick 境界で waitSec は常に従来と
 *   同じ値になるため、状態 JSON のハッシュ（ゴールデン）・保存・表示は不変。
 *   遅延加算（materialize）ではなく最小の増分パスにしたのはこのため（設計書 §3.6
 *   からの変更点。キャプチャが live な SimState を直接 JSON 化するため）。
 * - 処理順序は従来どおり「便 → グループ（ID順）→ 施設（キー順）」を保存する。
 *   起床グループは scan と ID 順にマージして処理し、乱数消費順を変えない。
 * - 睡眠索引は SimState の外（WeakMap）に置き、保存しない。復元時は索引が無い
 *   状態から全グループが scan に入っており、初回 tick の終わりに再構築される
 *   （= 復元直後の tick は従来どおり全グループを処理する）。
 *
 * テスト用に setPaxEventModeForTest(false) で従来経路へ切り替えられる（影照合）。
 */
let paxEventMode = true;

/** 施設フェーズのイベント化（PERF4-2）。テスト用に false へ切り替えると全施設走査（従来経路） */
let facilityEventMode = true;

export function setPaxEventModeForTest(on: boolean): void {
  paxEventMode = on;
}

export function setFacilityEventModeForTest(on: boolean): void {
  facilityEventMode = on;
}

export function isFacilityEventMode(): boolean {
  return facilityEventMode;
}

/**
 * 施設への参加通知（PERF4-2）。joinQueue から呼ぶ。
 * 施設フェーズの外（便・グループフェーズ）での参加は、その tick の施設フェーズで
 * 処理されるよう dirty にする。施設フェーズ中の参加は同一 tick の意味論に従う:
 * - 未処理の施設 → 作業リストに入れる（従来どおりこの tick に処理されうる）
 * - 処理済みの施設 → 翌 tick に回す（従来は翌 tick の stepFacility で初めて処理される）
 * - 処理中の施設自身 → 開始ループで拾い直すための印を立てる
 */
function noteFacilityJoin(state: SimState, key: string): void {
  if (!facilityEventMode) return;
  const rt = paxEventRuntime(state);
  const phase = rt.facPhase;
  if (phase) {
    if (key === phase.currentKey) {
      rt.facSelfJoin = true;
      return;
    }
    if (phase.processed.has(key)) {
      rt.facDue.set(key, state.now + 1);
      return;
    }
  }
  rt.facDirty.add(key);
}

/** 施設からの離脱通知（PERF4-2）。leaveFacility から呼ぶ（窓口が空く・キューが縮む変更） */
function noteFacilityLeave(state: SimState, key: string): void {
  if (!facilityEventMode) return;
  const rt = paxEventRuntime(state);
  if (rt.facPhase && key === rt.facPhase.currentKey) return; // 処理後の due 再計算で拾う
  rt.facDirty.add(key);
}

/** ゲート施設の浄化述語の署名: キュー内グループの便の (搭乗状態, ゲート) の並び */
function gatePurgeSig(sim: Simulation, queue: readonly string[]): string {
  const { state } = sim;
  return queue
    .map((id) => {
      const g = state.paxGroups[id];
      const f = g ? state.flights[g.flightId] : undefined;
      return f ? `${f.pax.boarding}/${f.pax.gateId ?? ''}` : '?';
    })
    .join(',');
}

/** 施設の処理後に「次に処理が必要な時刻」を再計算する（PERF4-2） */
function recomputeFacilityDue(sim: Simulation, key: string): void {
  const { state } = sim;
  const rt = paxEventRuntime(state);
  const fac = state.facilities[key];
  let due = Infinity;
  if (fac) {
    for (const id of fac.inService) {
      const su = state.paxGroups[id]?.serviceUntil;
      if (su != null && su < due) due = su;
    }
  }
  // 処理直後の施設は「開始可能な状態」が残らない（stepFacility が開始し尽くすか
  // 浄化し尽くす）ため、次に必要なのは処理中グループの完了だけ。キューへの参加や
  // 窓口数の変化は dirty / 署名の変化で拾う
  if (due === Infinity) rt.facDue.delete(key);
  else rt.facDue.set(key, due);
  if (key.startsWith('gate:')) {
    if (fac && fac.queue.length > 0) rt.facGateSig.set(key, gatePurgeSig(sim, fac.queue));
    else rt.facGateSig.delete(key);
  }
}

/** 開始余地があるか（自施設への参加を同じ tick で拾い直すかの判定） */
function facilityStartPossible(sim: Simulation, key: string): boolean {
  const fac = sim.state.facilities[key];
  if (!fac || fac.queue.length === 0) return false;
  return fac.inService.length < serversOf(sim, key);
}

/**
 * 施設フェーズのイベント経路（PERF4-2、perf4-design.md §3.5）。
 * 処理が起きる条件を満たした施設だけをキー順に stepFacility する:
 * - 処理中グループの完了が到来した（facDue）
 * - キューへの参加・離脱があった（facDirty。同一 tick の作業リスト意味論つき）
 * - 閉鎖集合が変わった（その tick は全施設）
 * - ゲート施設の浄化述語（便の搭乗状態・ゲート割当）が変わった（署名比較）
 * 空の施設・窓口満杯で完了も来ない施設は、従来でも訪問が no-op のため省略しても結果は変わらない。
 */
function stepFacilitiesEvent(sim: Simulation): void {
  const { state } = sim;
  const rt = paxEventRuntime(state);
  const keys = sortedFacilityKeys(state.facilities);
  const candidates = new Set<string>();
  // 閉鎖集合の署名変化（エリア閉鎖・ゲート閉鎖）は稀なので、その tick は全施設を処理する
  const closureSig = `${state.closedAreas.join(',')}|${state.closures.gates.join(',')}`;
  if (rt.facClosureSig !== null && rt.facClosureSig !== closureSig) {
    for (const k of keys) candidates.add(k);
  }
  rt.facClosureSig = closureSig;
  if (!rt.facInitialized) {
    // 初回（復元直後を含む）は全施設を1回処理して due・署名を確立する
    for (const k of keys) candidates.add(k);
    rt.facInitialized = true;
  }
  for (const k of rt.facDirty) candidates.add(k);
  rt.facDirty.clear();
  for (const [k, due] of rt.facDue) if (due <= state.now && state.facilities[k]) candidates.add(k);
  // ゲート施設の浄化述語の変化を検出する（キューがある施設だけ署名を持つ）
  for (const k of keys) {
    if (!k.startsWith('gate:')) continue;
    const fac = state.facilities[k]!;
    if (fac.queue.length === 0) continue;
    if (rt.facGateSig.get(k) !== gatePurgeSig(sim, fac.queue)) candidates.add(k);
  }
  const ordered = [...candidates].filter((k) => state.facilities[k]).sort();
  rt.facPhase = { currentKey: null, processed: new Set() };
  try {
    let i = 0;
    while (i < ordered.length) {
      const key = ordered[i++]!;
      if (rt.facPhase.processed.has(key)) continue;
      rt.facPhase.processed.add(key);
      rt.facPhase.currentKey = key;
      stepFacility(sim, key);
      rt.facPhase.currentKey = null;
      recomputeFacilityDue(sim, key);
      if (rt.facSelfJoin) {
        rt.facSelfJoin = false;
        // 自施設への参加は、従来は同じ stepFacility 呼び出しの開始ループで拾われる。
        // 開始余地がある場合だけ再訪する（完了・浄化は再訪でも no-op）
        if (facilityStartPossible(sim, key)) {
          stepFacility(sim, key);
          recomputeFacilityDue(sim, key);
        }
      }
      // 処理中に参加・離脱した未処理施設を、キー順を保って作業リストへ入れる
      if (rt.facDirty.size > 0) {
        for (const k of rt.facDirty) {
          if (rt.facPhase.processed.has(k)) {
            rt.facDue.set(k, state.now + 1);
            continue;
          }
          if (!ordered.includes(k)) {
            let pos = i;
            while (pos < ordered.length && ordered[pos]! < k) pos++;
            ordered.splice(pos, 0, k);
          }
        }
        rt.facDirty.clear();
      }
    }
  } finally {
    rt.facPhase = null;
  }
}

export function isPaxEventMode(): boolean {
  return paxEventMode;
}

/** 睡眠登録時の署名（外部変更の検出に使う、stepGroup の挙動を左右するフィールド群） */
interface PaxSleepEntry {
  state: PaxGroup['state'];
  retryAt: number;
  serviceUntil: number | null;
  facility: string | null;
  linkId: string | undefined;
  terminalId: string | null;
  routeLen: number;
  /** waitingBaggage 用: 自グループの手荷物がベルトに出た/回収された回数（PERF4-4） */
  bagVersion: number;
  /** 次に stepGroup が必要な時刻。null は外部イベント駆動（タイマーなし） */
  wakeAt: number | null;
  /** 睡眠中も毎 tick waitSec++ する状態か（従来 stepGroup が加算する状態） */
  inc: boolean;
  /**
   * 建物に入っていない（area なし）到達不能グループ。stepGroup は waitSec++ しかしないため、
   * タイマーでは起こさず、area が付く・noGate の入口戻しの条件がそろうときだけ起こす（2026-11-28 性能修正）
   */
  idleNoArea?: true;
}

interface PaxEventRuntime {
  sleep: Map<string, PaxSleepEntry>;
  /** 便ごとの「グループ構成の版数」（登録・終端遷移で増える。allResolved の dirty 判定用） */
  flightVersion: Map<string, number>;
  allResolvedCache: Map<string, { version: number; generated: boolean; result: boolean }>;
  // --- 施設イベント化（PERF4-2） ---
  /** 施設ごとの「次に処理が必要な時刻」（処理中グループの最小 serviceUntil） */
  facDue: Map<string, number>;
  /** この tick の施設フェーズで処理すべき施設（参加・離脱・外部変更の通知） */
  facDirty: Set<string>;
  /** ゲート施設の浄化述語の署名（キュー内グループの便の boarding/gateId） */
  facGateSig: Map<string, string>;
  /** 閉鎖集合（エリア＋ゲート）の署名。変化した tick は全施設を処理する */
  facClosureSig: string | null;
  /** 初回の全施設処理（due・署名の確立）が済んだか */
  facInitialized: boolean;
  /** 施設フェーズ実行中の作業状態（同一 tick の作業リスト意味論の再現用） */
  facPhase: { currentKey: string | null; processed: Set<string> } | null;
  /** 処理中の施設自身への参加が起きたか（開始ループで拾い直すための印） */
  facSelfJoin: boolean;
  // --- 占有の増分化（PERF4-3） ---
  /** エリア別占有人数（setGroupArea 経由でのみ更新される増分マップ） */
  occ: Map<string, number>;
  /** 現在 occ に数えられているグループ id（終端遷移の順序に依存しないための台帳） */
  occCounted: Set<string>;
}

const paxEventStore = new WeakMap<SimState, PaxEventRuntime>();

function paxEventRuntime(state: SimState): PaxEventRuntime {
  let rt = paxEventStore.get(state);
  if (!rt) {
    rt = {
      sleep: new Map(),
      flightVersion: new Map(),
      allResolvedCache: new Map(),
      facDue: new Map(),
      facDirty: new Set(),
      facGateSig: new Map(),
      facClosureSig: null,
      facInitialized: false,
      facPhase: null,
      facSelfJoin: false,
      occ: new Map(),
      occCounted: new Set(),
    };
    // 占有の初期構築（復元直後など）: 現在の activePax から全構築する。
    // 以後は setGroupArea / registerGroup が増分で維持する
    for (const id of state.activePax) {
      const g = state.paxGroups[id];
      if (g && g.area && !PAX_FINAL_STATES.includes(g.state)) {
        rt.occ.set(g.area, (rt.occ.get(g.area) ?? 0) + g.count);
        rt.occCounted.add(id);
      }
    }
    paxEventStore.set(state, rt);
  }
  return rt;
}

/** 便のグループ構成が変わった（登録・終端遷移）ことを記録する */
function bumpFlightPax(state: SimState, flightId: string): void {
  const rt = paxEventRuntime(state);
  rt.flightVersion.set(flightId, (rt.flightVersion.get(flightId) ?? 0) + 1);
}

/** 占有マップからグループを外す（PERF4-3） */
function occUncount(state: SimState, g: PaxGroup): void {
  const rt = paxEventRuntime(state);
  if (!rt.occCounted.delete(g.id)) return;
  if (!g.area) return;
  const v = (rt.occ.get(g.area) ?? 0) - g.count;
  if (v <= 0) rt.occ.delete(g.area);
  else rt.occ.set(g.area, v);
}

/**
 * グループの所在エリアを変更する唯一の経路（PERF4-3、perf4-design.md §3.7）。
 * エリア別占有（areaOccupancy）の増分マップを同時に維持する。
 * 数え替えは「現在数えられているか」の台帳で駆動するため、終端状態への遷移と
 * area のクリアの順序に依存しない。
 */
export function setGroupArea(state: SimState, g: PaxGroup, area: string | null): void {
  if (g.area === area) return;
  occUncount(state, g);
  g.area = area;
  if (area && !PAX_FINAL_STATES.includes(g.state)) {
    const rt = paxEventRuntime(state);
    rt.occ.set(area, (rt.occ.get(area) ?? 0) + g.count);
    rt.occCounted.add(g.id);
  }
}

/**
 * 搭乗中便の allResolved（全グループ終端か）の dirty 化（設計書 §3.4）。
 * every の結果はグループの終端状態の集合だけで決まるため、構成の版数が
 * 変わっていない便では前回値を再利用しても結果は同一になる。
 */
function allResolvedCached(sim: Simulation, f: Flight): boolean {
  const { state } = sim;
  const rt = paxEventRuntime(state);
  const version = rt.flightVersion.get(f.id) ?? 0;
  const c = rt.allResolvedCache.get(f.id);
  if (c && c.version === version && c.generated === f.pax.generated) return c.result;
  const result = f.pax.generated && groupsOf(state, f.id).every((g) => PAX_FINAL_STATES.includes(g.state));
  rt.allResolvedCache.set(f.id, { version, generated: f.pax.generated, result });
  return result;
}

function sleepSignature(state: SimState, g: PaxGroup): Omit<PaxSleepEntry, 'wakeAt' | 'inc'> {
  return {
    state: g.state,
    retryAt: g.retryAt,
    serviceUntil: g.serviceUntil,
    facility: g.facility,
    linkId: g.terminalLinkWaitingId,
    terminalId: g.terminalId,
    routeLen: g.route.length,
    bagVersion: g.state === 'waitingBaggage' ? bagGroupVersion(state, g.id) : 0,
  };
}

/** stranded で area なしのとき stepGroup が実処理をする条件（入口戻し・再計画）。それ以外は waitSec++ のみ */
const strandedNoAreaIdle = (g: PaxGroup): boolean => g.state === 'stranded' && !g.area && !(g.reason === 'noGate' && g.terminalId);

function sleepSignatureChanged(state: SimState, e: PaxSleepEntry, g: PaxGroup): boolean {
  return (
    (e.idleNoArea === true && !strandedNoAreaIdle(g)) ||
    e.state !== g.state ||
    e.retryAt !== g.retryAt ||
    e.serviceUntil !== g.serviceUntil ||
    e.facility !== g.facility ||
    e.linkId !== g.terminalLinkWaitingId ||
    e.terminalId !== g.terminalId ||
    e.routeLen !== g.route.length ||
    e.bagVersion !== (g.state === 'waitingBaggage' ? bagGroupVersion(state, g.id) : 0)
  );
}

/**
 * グループが眠れる状態かを判定し、睡眠エントリを返す（眠れない場合は null）。
 * 眠れない = 毎 tick の実処理が要る状態（歩行系・出現処理）。
 */
function classifySleep(state: SimState, g: PaxGroup): PaxSleepEntry | null {
  const sig = sleepSignature(state, g);
  switch (g.state) {
    case 'queuing':
    case 'boardingQueue':
    case 'waitingTransport':
      // 連絡設備の容量待ちだけは retryAt のタイマーで起きる。それ以外は施設側のイベント駆動
      return g.terminalLinkWaitingId ? { ...sig, wakeAt: g.retryAt, inc: true } : { ...sig, wakeAt: null, inc: true };
    case 'waitingBus':
    case 'onBus':
      return { ...sig, wakeAt: null, inc: true };
    case 'inService':
      // 施設キーがあれば完了は施設フェーズが処理する。なければ serviceUntil のタイマー
      return g.facility ? { ...sig, wakeAt: null, inc: false } : { ...sig, wakeAt: g.serviceUntil, inc: false };
    case 'stranded':
    case 'waitingFacility':
      // area なしの到達不能グループは retryAt が過ぎても stepGroup が waitSec++ しかしない。
      // 従来は retryAt（過去）のタイマーで毎 tick 起きて眠り直していた（件数に比例する空回り）。
      // waitSec は睡眠中の inc で同じく毎 tick 加算されるため、結果は同一
      if (strandedNoAreaIdle(g)) return { ...sig, wakeAt: null, inc: true, idleNoArea: true };
      return { ...sig, wakeAt: g.retryAt, inc: true };
    case 'waitingBaggage':
      // 手荷物がベルトに出る/回収されるたびに署名（bagVersion）が変わって起きる（PERF4-4）。
      // 登録時点で既に受取可能な場合は、将来の遷移が起きないため眠らせない
      // （従来は次の tick の stepGroup で受け取りに進む）
      if (groupBagsOnBelt(state, g.id)) return null;
      return { ...sig, wakeAt: null, inc: true };
    case 'dwelling':
      return { ...sig, wakeAt: g.retryAt, inc: false };
    default:
      return null;
  }
}

/** 終端状態か（PAX_FINAL_STATES と同じ集合。毎 tick・グループごとに呼ぶため比較で書く） */
export const isPaxFinal = (s: PaxGroup['state']): boolean => s === 'boarded' || s === 'exited' || s === 'missed' || s === 'cancelled';

/**
 * 台帳 activePax から終端グループを落とす（従来の filter と同じ内容・同じ順で occUncount を呼ぶ）。
 * 終端が 1 件も無い tick は同じ配列をそのまま返し、毎 tick の作り直しを避ける（2026-12-08）
 */
function dropFinalPax(state: SimState, ids: string[]): string[] {
  const groups = state.paxGroups;
  let first = -1;
  for (let i = 0; i < ids.length; i++) {
    if (isPaxFinal(groups[ids[i]!]!.state)) {
      first = i;
      break;
    }
  }
  if (first < 0) return ids;
  const out = ids.slice(0, first);
  for (let i = first; i < ids.length; i++) {
    const g = groups[ids[i]!]!;
    if (!isPaxFinal(g.state)) out.push(ids[i]!);
    else occUncount(state, g); // 安全網（PERF4-3）: 終端グループは占有から外す
  }
  return out;
}

/** イベント経路のグループ＋施設フェーズ（stepPassengers から呼ばれ、便フェーズは共通） */
function stepPaxEventPhases(sim: Simulation, pd: ReturnType<typeof paxDetailStart>): void {
  const { state } = sim;
  const rt = paxEventRuntime(state);
  promotePendingPax(sim);
  const idx = paxScan(state);
  // 占有は増分マップのスナップショット（PERF4-3）。フェーズ開始時点の所在で固定され、
  // 従来の「フェーズ冒頭に全構築」と同じ意味論になる（眠っているグループも数えられている。
  // pending は area が無く従来も数えない）
  const occupancy = new Map(rt.occ);
  pd?.mark('occupancy');
  // 睡眠中の検証: 終端は落とし、署名変化・タイマー到来は起こす。それ以外は waitSec だけ進める
  const due: string[] = [];
  if (rt.sleep.size > 0) {
    // forEach は [id, e] の組を作らないため、眠っているグループが多いときの毎 tick の割り当てを避けられる（2026-12-08）。
    // 走査順は結果に影響しない（起こすグループは下で発行順に並べ直し、それ以外は自グループの waitSec だけを進める）
    const now = state.now;
    const groups = state.paxGroups;
    rt.sleep.forEach((e, id) => {
      const g = groups[id];
      if (!g || isPaxFinal(g.state)) {
        rt.sleep.delete(id);
        if (g) occUncount(state, g); // 安全網: 終端遷移が area を経由しなかった場合の掃除
        return;
      }
      if (sleepSignatureChanged(state, e, g) || (e.wakeAt !== null && e.wakeAt <= now)) {
        due.push(id);
        rt.sleep.delete(id);
        return;
      }
      if (e.inc) g.waitSec++;
    });
  }
  due.sort((a, b) => paxSeq(a) - paxSeq(b));
  const dueSet = new Set(due);
  // scan（覚醒）と due（起床）を ID 順にマージして処理する（従来の処理順と同一）
  const scan = idx.scan;
  const processed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < scan.length && j < due.length) {
    const id = paxSeq(scan[i]!) < paxSeq(due[j]!) ? scan[i++]! : due[j++]!;
    processed.push(id);
    stepGroup(sim, state.paxGroups[id]!, occupancy);
  }
  while (i < scan.length) {
    const id = scan[i++]!;
    processed.push(id);
    stepGroup(sim, state.paxGroups[id]!, occupancy);
  }
  while (j < due.length) {
    const id = due[j++]!;
    processed.push(id);
    stepGroup(sim, state.paxGroups[id]!, occupancy);
  }
  const awakeCount = processed.length;
  // 終了したグループを処理対象から外す（台帳の activePax も従来どおり同じ条件で落とす）
  idx.scan = idx.scan.filter((id) => !PAX_FINAL_STATES.includes(state.paxGroups[id]!.state));
  state.activePax = state.activePax.filter((id) => {
    const g = state.paxGroups[id]!;
    if (!PAX_FINAL_STATES.includes(g.state)) return true;
    occUncount(state, g); // 安全網（PERF4-3）: 終端グループは占有から外す
    return false;
  });
  pd?.mark('groups');
  if (facilityEventMode) stepFacilitiesEvent(sim);
  else stepFacilitiesFull(sim);
  pd?.finish('facility');
  // 再登録: この tick に処理したグループのうち眠れる状態のものを索引へ移す。
  // 施設フェーズで遷移した後の状態で分類するため、施設フェーズの後に行う
  const sleepingNow: string[] = [];
  const returning: string[] = [];
  for (const id of processed) {
    const g = state.paxGroups[id];
    if (!g || PAX_FINAL_STATES.includes(g.state)) continue;
    if (g.state === 'toAirport' && g.appearAt > state.now) {
      // 出現が未来へ戻った出発グループは pending へ（従来も出現まで無処理）
      idx.pending.push(id);
      sleepingNow.push(id);
      continue;
    }
    const entry = classifySleep(state, g);
    if (entry) {
      rt.sleep.set(id, entry);
      sleepingNow.push(id);
    } else if (dueSet.has(id)) {
      returning.push(id);
    }
  }
  if (sleepingNow.length > 0) {
    const sleepSet = new Set(sleepingNow);
    idx.scan = idx.scan.filter((id) => !sleepSet.has(id));
  }
  if (returning.length > 0) {
    // scan も returning も発行順なので番号順を保ったままマージする
    const merged: string[] = [];
    let a = 0;
    let b = 0;
    const cur = idx.scan;
    while (a < cur.length && b < returning.length) {
      if (paxSeq(cur[a]!) < paxSeq(returning[b]!)) merged.push(cur[a++]!);
      else merged.push(returning[b++]!);
    }
    while (a < cur.length) merged.push(cur[a++]!);
    while (b < returning.length) merged.push(returning[b++]!);
    idx.scan = merged;
  }
  notePaxScale({
    paxScan: awakeCount,
    paxPending: idx.pending.length,
    paxSleeping: rt.sleep.size,
    paxAwake: awakeCount,
  });
}

export { groupsOf as groupsOfFlight };

/**
 * 条件に合う未完了のグループを乗り遅れ（または欠航）にして、乗り遅れ人数を返す。補償は onPaxMissed。
 * forced が null のときの理由は従来どおり（ゲートなし・到達不能・施設閉鎖・間に合わず）
 */
/** ハブの集計（フェーズ 4 §5.4）。記録があるときだけ作る */
export function hubStatsOf(state: SimState): NonNullable<SimState['hubStats']> {
  return (state.hubStats ??= { spawned: 0, connected: 0, missed: 0, noShow: 0, byLink: {} });
}

/** エリア種別・ステップ → 詰まり分類（手続き系だけを対応付ける。それ以外は分類しない） */
const AREA_KIND_BOTTLENECK: Partial<Record<AreaNode['kind'], MissBottleneck>> = {
  checkIn: 'checkIn',
  security: 'security',
  emigration: 'emigration',
  immigration: 'immigration',
  customs: 'customs',
  transferSecurity: 'transferSecurity',
};
const STEP_BOTTLENECK: Partial<Record<PaxStep, MissBottleneck>> = { ...AREA_KIND_BOTTLENECK };

/**
 * 乗り遅れが確定した瞬間の詰まり箇所を分類する（missGroups が area / facility を捨てる前に呼ぶ）。
 * 判定の根拠:
 * - 理由が構造的なもの（ゲートなし・到達不能・施設閉鎖・バスなし）は、その理由自体を分類にする。
 * - 'late' は確定時点の状態で分ける。行列にいる間は、並んでいる施設がボトルネック
 *   （facility キーはゲートが `gate:<施設ID>`、それ以外はエリア ID で、その種別が手続き先）。
 *   移動中は徒歩、搭乗開始を待つ待機は搭乗口、空港へ向かう途中はアクセスとする。
 * - 乗継客が手続きの行列の外（移動・待機）で締切を迎えた場合は、個別の手続きではなく乗継時間の不足として分ける
 *   （乗継保安・入国審査の行列にいる場合はそちらの分類を優先する）。
 */
function classifyMiss(sim: Simulation, g: PaxGroup, reason: MissReason): { category: MissBottleneck; spotId: string | null } {
  if (reason === 'noGate') return { category: 'noGate', spotId: null };
  if (reason === 'noBus') return { category: 'bus', spotId: null };
  // 5-13 T5: 理由そのものは 'unreachable' のまま、内訳だけ「完成待ち」に差し替える
  if (reason === 'unreachable') return { category: isRoutePending(sim.state, g.id) ? 'routePending' : 'unreachable', spotId: g.area };
  if (reason === 'facilityClosed') return { category: 'facilityClosed', spotId: g.area };
  // reason === 'late'（forced の場合に備え、状態由来の理由もここで拾う）
  if (g.state === 'stranded') return { category: isRoutePending(sim.state, g.id) ? 'routePending' : 'unreachable', spotId: g.area };
  if (g.state === 'waitingFacility') return { category: 'facilityClosed', spotId: g.area };
  if (g.state === 'waitingBus' || g.state === 'onBus') return { category: 'bus', spotId: null };
  if (g.state === 'toAirport' || g.state === 'accessWalk' || g.state === 'waitingTransport') {
    return { category: 'access', spotId: g.accessLeg?.facilityId ?? null };
  }
  if (g.state === 'queuing' || g.state === 'inService' || g.state === 'boardingQueue') {
    const key = g.facility;
    if (key) {
      if (key.startsWith('gate:')) return { category: 'gate', spotId: key.slice('gate:'.length) };
      const kind = sim.ctx.terminal.areas[key]?.kind;
      const byKind = kind ? AREA_KIND_BOTTLENECK[kind] : undefined;
      if (byKind) return { category: byKind, spotId: key };
    }
    const step = g.steps[g.stepIndex];
    const byStep = step ? STEP_BOTTLENECK[step] : undefined;
    if (byStep) return { category: byStep, spotId: g.area };
    // トイレ・店舗など手続き系でない行列で締切を迎えた
    return { category: 'other', spotId: g.area };
  }
  const step = g.steps[g.stepIndex];
  if (step === 'transferSecurity') return { category: 'transferSecurity', spotId: g.area };
  if (g.transfer) return { category: 'transferLate', spotId: g.area };
  if (g.state === 'walking') return { category: 'walking', spotId: g.area };
  if (g.state === 'dwelling' || step === 'gate') return { category: 'gate', spotId: g.area };
  return { category: 'other', spotId: g.area };
}

export function missGroups(sim: Simulation, f: Flight, forced: MissReason | null, pred: (g: PaxGroup) => boolean = () => true): number {
  const { state } = sim;
  const p = f.pax;
  let missed = 0;
  let transferMissed = 0;
  for (const g of groupsOf(state, f.id)) {
    if (PAX_FINAL_STATES.includes(g.state) || !pred(g)) continue;
    const reason: MissReason =
      forced ?? (!p.gateId ? 'noGate' : g.state === 'stranded' ? 'unreachable' : g.state === 'waitingFacility' ? 'facilityClosed' : 'late');
    // 乗り遅れの内訳: area / facility を捨てる前に詰まり箇所を分類して記録する（欠航は乗り遅れに数えない）
    const miss = reason !== 'cancelled' ? classifyMiss(sim, g, reason) : null;
    leaveFacility(state, g);
    g.state = reason === 'cancelled' ? 'cancelled' : 'missed';
    g.reason = reason;
    g.finishedAt = state.now;
    setGroupArea(sim.state, g, null);
    g.route = [];
    delete g.busTrip;
    if (reason !== 'cancelled') {
      if (miss) recordMissBreakdown(state, miss.category, miss.spotId, g.count);
      if (g.stepFree) recordJourneyStepFreeMiss(state, g.count);
      p.missed += g.count;
      state.paxStats.missed += g.count;
      missed += g.count;
      if (g.transfer) transferMissed += g.count;
    }
  }
  bumpFlightPax(state, f.id);
  // 乗継の失敗は補償が別（600/人）。乗り遅れ率には p.missed として含まれる
  if (missed - transferMissed > 0) onPaxMissed(sim, f, missed - transferMissed);
  if (transferMissed > 0) {
    onTransferMissed(sim, transferMissed);
    hubStatsOf(state).missed += transferMissed;
  }
  return missed;
}

/** 搭乗締切: 搭乗していない旅客は乗り遅れとして記録する */
function closeBoarding(sim: Simulation, f: Flight, forced: MissReason | null): void {
  const { state } = sim;
  const p = f.pax;
  // 乗継のノーショー（フェーズ 4 §5.4）: 到着便の欠航などで、計画された乗継客が現れなかった分
  if (f.plannedTransferIn !== undefined) {
    const noShow = Math.max(0, f.plannedTransferIn - (p.transferIn ?? 0) - (p.transferNoShow ?? 0));
    if (noShow > 0) {
      p.transferNoShow = (p.transferNoShow ?? 0) + noShow;
      hubStatsOf(state).noShow += noShow;
    }
  }
  const missed = missGroups(sim, f, forced);
  // 欠航便の預け手荷物は、地上作業が走らないので締め処理で終端状態（leftBehind / offloaded）にする（1-09 / B-1）
  if (forced === 'cancelled') reconcileDepartureBags(sim, f.id, true);
  p.boarding = 'closed';
  log(state, { t: state.now, kind: 'boardingClosed', aircraftId: f.aircraftId, note: `${f.number} 搭乗 ${p.boarded} / 乗り遅れ ${p.missed}` });
  if (missed > 0) log(state, { t: state.now, kind: 'paxMissed', aircraftId: f.aircraftId, note: `${f.number} ${missed}人` });
}

function generateDeparturePax(sim: Simulation, f: Flight): void {
  const { state, ctx } = sim;
  const p = f.pax;
  p.generated = true;
  const aircraft = state.aircraft[f.aircraftId];
  const stand = aircraft?.standId ? ctx.stands[aircraft.standId] : undefined;
  const remote = !!stand && !stand.contact;
  const terminalCount = Object.keys(ctx.terminal.byTerminal).length;
  if (remote && !p.gateId && (ctx.layout.stands[stand.id]?.remoteBoarding !== undefined || !!state.bus)) {
    p.generated = false;
    p.booked = 0;
    const firstFailure = !p.busFailure;
    p.busFailure ??= ctx.layout.stands[stand.id]?.remoteBoarding === 'none' ? 'disabled' : 'unconfigured';
    if (firstFailure) {
      const reason = ctx.layout.stands[stand.id]?.remoteBoarding === 'none' ? '無効' : '未設定または利用不可';
      log(state, { t: state.now, kind: 'disruption', aircraftId: f.aircraftId, note: `リモートスポット ${stand.id} のバスゲートが${reason}のため出発旅客を生成しません` });
    }
    return;
  }
  const terminal = (p.gateId ? ctx.terminal.gates[p.gateId]?.terminalId : null) ?? (terminalCount === 1 ? ctx.paxTerminal : null);
  if (terminalCount === 0) return; // ターミナルのない空港では従来どおり旅客なし
  const seats = f.seats ?? resolveType(sim.ctx.types, state.aircraft[f.aircraftId]!.typeId).seats;
  // 需要の急増（障害）で予約が増える。座席数が上限
  const surge = demandFactorAt(state);
  withRng(state, (rng) => {
    let remaining = f.plannedPax ?? Math.round(seats * (LOAD_FACTOR.min + rng.next() * (LOAD_FACTOR.max - LOAD_FACTOR.min)));
    if (surge !== 1) remaining = Math.min(seats, Math.round(remaining * surge));
    // 既に降機して生成済みの乗継グループは、この代入で消えないよう足して戻す（生成後に来た分は生成時に加算済み）
    p.booked = remaining + (p.transferIn ?? 0);
    while (remaining > 0) {
      const count = Math.min(remaining, rng.int(1, MAX_GROUP_SIZE));
      remaining -= count;
      const dist = PAX_ARRIVAL_TABLE[paxScaleStage(sim)][f.routeType === 'international' ? 'international' : 'domestic'];
      const minutesBefore = triangular(rng.next(), dist.latest, dist.mode, dist.earliest);
      addGroup(sim, rng, f, count, Math.round(f.scheduled - minutesBefore * 60), terminal);
    }
  });
}

/** ゲート変更後に出発グループが向かうターミナル（ゲートの所属。単一ターミナルの空港では旅客ターミナル） */
function gateChangeTerminal(sim: Simulation, gateId: string | null): string | null {
  const terminalCount = Object.keys(sim.ctx.terminal.byTerminal).length;
  return (gateId ? sim.ctx.terminal.gates[gateId]?.terminalId : null) ?? (terminalCount === 1 ? sim.ctx.paxTerminal : null);
}

/** Reassigns passengers after an operational gate change, preserving their current location. */
function reconcileDepartureGate(sim: Simulation, f: Flight, gateId: string | null): void {
  const terminalId = gateChangeTerminal(sim, gateId);
  for (const g of groupsOf(sim.state, f.id)) {
    if (PAX_FINAL_STATES.includes(g.state)) continue;
    if (g.state === 'toAirport' && g.area === null) {
      g.terminalId = terminalId;
      delete g.targetTerminalId;
      continue;
    }
    const prevTarget = g.targetTerminalId;
    g.targetTerminalId = terminalId !== g.terminalId ? terminalId : null;
    if (!g.targetTerminalId) delete g.targetTerminalId;
    if (g.steps[g.stepIndex] !== 'gate') continue;
    if (g.facility?.startsWith('gate:')) leaveFacility(sim.state, g);
    if (g.terminalLinkId && g.route.length > 0 && g.legProgress > 0) {
      // 連絡設備の区間を歩行中は再計画を完了後に遅らせる。その間は旧い目的地への
      // target を残す（消すと歩行中の経路が P6 違反になる）
      if (prevTarget) g.targetTerminalId = prevTarget;
      g.replanAfterTerminalLink = true;
      continue;
    }
    releaseUnstartedTransportReservation(sim, g);
    delete g.terminalLinkWaitingId;
    delete g.terminalLinkPaxAccumulated;
    delete g.replanAfterTerminalLink;
    g.route = [];
    g.legProgress = 0;
    g.legLength = 0;
    if (g.area) planStep(sim, g);
  }
}

/** 出発旅客グループを追加する（テスト・デバッグ用にも公開） */
export interface PassengerAccess {
  stepFree?: boolean;
}

export function addDepartureGroup(
  sim: Simulation,
  flightId: string,
  count: number,
  appearAt: number,
  bags = 0,
  access: PassengerAccess = {},
): PaxGroup | null {
  const f = sim.state.flights[flightId];
  const terminalCount = Object.keys(sim.ctx.terminal.byTerminal).length;
  const terminal = (f?.pax.gateId ? sim.ctx.terminal.gates[f.pax.gateId]?.terminalId : null) ?? (terminalCount === 1 ? sim.ctx.paxTerminal : null);
  if (!f || f.direction !== 'departure' || terminalCount === 0) return null;
  f.pax.generated = true;
  f.pax.booked += count;
  return withRng(sim.state, (rng) => addGroup(sim, rng, f, count, appearAt, terminal, bags, access));
}

function addGroup(
  sim: Simulation,
  rng: Rng,
  f: Flight,
  count: number,
  appearAt: number,
  terminalId: string | null,
  bagsFixed?: number,
  access: PassengerAccess = {},
): PaxGroup {
  const { state } = sim;
  let bags = 0;
  for (let i = 0; i < count; i++) if (rng.next() < BAG_PROB) bags++;
  if (bagsFixed !== undefined) bags = bagsFixed;
  const steps: PaxStep[] = [];
  // フェーズ 4 §4.4: 国際は手荷物なしでも 90% がチェックインに寄る（乱数の消費は国内と同じ 1 回）
  const intl = f.routeType === 'international';
  if (bags > 0 || rng.next() < (intl ? 0.9 : COUNTER_WITHOUT_BAGS_PROB)) steps.push('checkIn');
  steps.push('security');
  if (intl) steps.push('emigration');
  // 店舗・飲食店があるターミナルでは、一部の旅客が出発区域で立ち寄る（時間に余裕があるときだけ）
  if (shopAreas(sim, terminalId).length > 0 && rng.next() < BALANCE.retail.shopVisitProb) steps.push('shop');
  if (rng.next() < RESTROOM_PROB) steps.push('restroom');
  // ラウンジ（5-19 2A の運営モード接続）: 利用資格のあるラウンジがあるターミナルでのみ
  // 乱数を消費する（ラウンジのない空港では従来の乱数列・結果を変えない）
  if (loungeAreas(sim, terminalId).length > 0 && rng.next() < BALANCE.lounge.visitProb) steps.push('lounge');
  steps.push('gate');
  const id = nextId(state, 'pg');
  const g: PaxGroup = {
    id,
    flightId: f.id,
    direction: 'departure',
    terminalId,
    count,
    bags,
    state: 'toAirport',
    steps,
    stepIndex: 0,
    area: null,
    route: [],
    legProgress: 0,
    legLength: 0,
    facility: null,
    serviceUntil: null,
    appearAt,
    finishedAt: null,
    securityCleared: false,
    ...((access.stepFree ?? needsStepFreeRoute(state.seed, id)) ? { stepFree: true } : {}),
    boardedGate: null,
    waitSec: 0,
    walkSec: 0,
    reason: null,
    retryAt: 0,
  };
  registerGroup(state, g);
  return g;
}

/** 三角分布（u: [0,1) の一様乱数） */
function triangular(u: number, a: number, c: number, b: number): number {
  const fc = (c - a) / (b - a);
  return u < fc ? a + Math.sqrt(u * (b - a) * (c - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - c));
}

// ---------------------------------------------------------------- 乗継（フェーズ 4 §5.4）

type TransferKind = NonNullable<PaxGroup['transfer']>['kind'];

const TRANSFER_STEPS: Record<TransferKind, PaxStep[]> = {
  DD: ['transferSecurity', 'gate'],
  DI: ['transferSecurity', 'emigration', 'gate'],
  ID: ['immigration', 'transferSecurity', 'gate'],
  II: ['transferSecurity', 'gate'],
};

/** 乗継専用の乱数（便ごとに保持し、状態を書き戻す） */
function withTransferRng<T>(state: SimState, p: FlightPax, flightId: string, fn: (rng: Rng) => T): T {
  const rng = new Rng(p.transferRng ?? seedFromString(`${state.seed}:xfer:${flightId}`));
  const v = fn(rng);
  p.transferRng = rng.state();
  return v;
}

/** まだ降機していない乗継の計画（先頭のもの）。進み具合は生成済みの乗継グループから数える */
function nextTransferEntry(state: SimState, f: Flight): { depFlightId: string; kind: TransferKind; remaining: number } | null {
  for (const entry of f.transferPlan ?? []) {
    const done = groupsOf(state, entry.depFlightId)
      .filter((g) => g.transfer?.fromFlightId === f.id)
      .reduce((s, g) => s + g.count, 0);
    if (done < entry.pax) return { depFlightId: entry.depFlightId, kind: entry.kind, remaining: entry.pax - done };
  }
  return null;
}

/** 乗継グループを作る: 出発便のグループとして登録し、到着便の索引にも入れる（人数保存のため） */
function addTransferGroup(
  sim: Simulation,
  f: Flight,
  entry: { depFlightId: string; kind: TransferKind },
  size: number,
  bags: number,
  gateId: string | null,
  trng: Rng,
): void {
  const { state, ctx } = sim;
  const dep = state.flights[entry.depFlightId];
  const access = gateId ? ctx.terminal.gates[gateId] : undefined;
  const arrIntl = f.routeType === 'international';
  const deplaneArea = arrIntl ? (access?.deplaneIntl ?? null) : (access?.deplane ?? null);
  const terminalId = access?.terminalId ?? null;
  const steps: PaxStep[] = [...TRANSFER_STEPS[entry.kind]];
  // 任意の立ち寄りは専用の乱数で決める（地元の出発と同じ確率・順序）
  if (shopAreas(sim, terminalId).length > 0 && trng.next() < BALANCE.retail.shopVisitProb) steps.splice(steps.length - 1, 0, 'shop');
  if (trng.next() < RESTROOM_PROB) steps.splice(steps.length - 1, 0, 'restroom');
  // ラウンジも地元出発と同じ確率・順序（shop → restroom の後、gate の前）で積む（PAX-4）。
  // 実際に寄るかは planLounge が余裕（minSlackMin）で判定するので、短い乗継では自動で飛ばされる
  if (loungeAreas(sim, terminalId).length > 0 && trng.next() < BALANCE.lounge.visitProb) steps.splice(steps.length - 1, 0, 'lounge');
  // 出発便のゲートが未確定でも、計画スポットから所属ターミナルは分かる。跨ターミナル乗継では
  // targetTerminalId がないと経路が割当て先外と判定される（不変条件 P6）ため、計画スポットで補う
  const depGateId = dep?.pax.gateId ?? (dep?.plannedStandId ? ctx.standGate[dep.plannedStandId] ?? null : null);
  const depGateTerminal = depGateId ? ctx.terminal.gates[depGateId]?.terminalId ?? null : null;
  const id = nextId(state, 'pg');
  const g: PaxGroup = {
    id,
    flightId: entry.depFlightId,
    direction: 'departure',
    terminalId,
    ...(depGateTerminal && depGateTerminal !== terminalId ? { targetTerminalId: depGateTerminal } : {}),
    transfer: { fromFlightId: f.id, kind: entry.kind },
    count: size,
    bags,
    state: 'walking',
    steps,
    stepIndex: 0,
    area: deplaneArea,
    route: [],
    legProgress: 0,
    legLength: 0,
    facility: null,
    serviceUntil: null,
    appearAt: state.now,
    finishedAt: null,
    securityCleared: false,
    accessDone: true,
    ...(needsStepFreeRoute(state.seed, id) ? { stepFree: true } : {}),
    boardedGate: null,
    waitSec: 0,
    walkSec: 0,
    reason: null,
    retryAt: 0,
  };
  registerGroup(state, g);
  (state.flightPax[f.id] ??= []).push(g.id);
  // 手荷物は到着便の手荷物として作る（搬送の完了時に出発便へ付け替える）
  transferArrivalBags(sim, g, f.aircraftId, f.id, entry.depFlightId);
  if (dep) {
    dep.pax.transferIn = (dep.pax.transferIn ?? 0) + size;
    // 出発旅客の生成が済んでいれば予約数にも足す。まだなら生成時に transferIn から足される（二重に数えない）
    if (dep.pax.generated) dep.pax.booked += size;
  }
  f.pax.transferOut = (f.pax.transferOut ?? 0) + size;
  hubStatsOf(state).spawned += size;
  if (dep && (dep.pax.boarding === 'closed' || dep.status === 'completed' || dep.status === 'cancelled')) {
    // 出発便の締切後に生まれた乗継は、その場で乗り遅れにする（人数保存を保つため）
    const cancelled = dep.status === 'cancelled';
    bumpFlightPax(state, g.flightId);
    g.state = cancelled ? 'cancelled' : 'missed';
    g.reason = cancelled ? 'cancelled' : 'late';
    g.finishedAt = state.now;
    setGroupArea(sim.state, g, null);
    if (!cancelled) {
      // 乗り遅れの内訳: 締切後に生まれた乗継は、接続できなかったこと自体が理由（乗継時間の不足）
      recordMissBreakdown(state, 'transferLate', null, size);
      dep.pax.missed += size;
      state.paxStats.missed += size;
      onTransferMissed(sim, size);
      hubStatsOf(state).missed += size;
    }
    return;
  }
  if (f.pax.bus && gateId && deplaneArea) {
    g.state = 'waitingBus';
    setGroupArea(sim.state, g, null);
  } else if (!g.area) {
    g.state = 'stranded';
    g.reason = 'unreachable';
  } else {
    planStep(sim, g);
  }
}

// ---------------------------------------------------------------- 到着便

function stepArrivalFlight(sim: Simulation, f: Flight): void {
  const { state, ctx } = sim;
  const p = f.pax;
  if (f.block === null) return;
  const ac = state.aircraft[f.aircraftId]!;
  let gateId = ac.standId ? (ctx.standGate[ac.standId] ?? null) : null;
  // バスゲートがある運航: ゲートのないスポットの到着旅客は、スポットでランプバスを待ち、バスゲートの降機口へ運ばれる
  if (ac.standId && (state.bus || ctx.layout.stands[ac.standId]?.remoteBoarding !== undefined)) {
    const busGate = applyBusArrival(sim, f, ac);
    if (busGate !== undefined) gateId = busGate;
  }
  const assignedStand = ac.standId ? ctx.stands[ac.standId] : undefined;
  const remoteGateMissing = !!assignedStand && !assignedStand.contact && !gateId && (
    ctx.layout.stands[assignedStand.id]?.remoteBoarding !== undefined || !!state.bus
  );
  if (remoteGateMissing) p.busFailure ??= 'unconfigured';
  if (remoteGateMissing) return;
  if (!p.generated) {
    const seats = f.seats ?? resolveType(ctx.types, ac.typeId).seats;
    const access = gateId ? ctx.terminal.gates[gateId] : undefined;
    const stand = ac.standId ? ctx.stands[ac.standId] : undefined;
    const legacyRemote = !!stand && !stand.contact && ctx.layout.stands[stand.id]?.remoteBoarding === undefined && !state.bus;
    p.generated = true;
    withRng(state, (rng) => {
      p.booked = (access?.terminalId || (stand?.contact && ctx.paxTerminal) || legacyRemote)
        ? (f.plannedPax ?? Math.round(seats * (LOAD_FACTOR.min + rng.next() * (LOAD_FACTOR.max - LOAD_FACTOR.min))))
        : 0;
      p.deplaneRemaining = p.booked;
      // 手荷物受取所: 降機口から近い受取所。ベルトが空くまで手荷物は出ない
      const deplaneArea = f.routeType === 'international' ? (access?.deplaneIntl ?? null) : (access?.deplane ?? null);
      if (access && deplaneArea) {
        // 自ターミナル優先。受取所が無い/届かない場合は、リンク複合体（サテライト）の
        // 受取所も探す。到達可否はエリアグラフの経路で判定する
        const claimsOf = (terminalIds: readonly string[]) => new Map(
          terminalIds.flatMap((t) => ctx.terminal.byTerminal[t] ?? [])
            .filter((id) => ctx.terminal.areas[id]!.kind === 'baggageClaim').map((id) => [id, 0] as const),
        );
        let r = findPaxRoute(ctx.terminal, { complexOf: complexKeyOf(sim), from: deplaneArea, goals: claimsOf([access.terminalId!]) });
        if (!r) {
          const linked = serviceTerminalIds(sim, access.terminalId).filter((t) => t !== access.terminalId);
          if (linked.length > 0) r = findPaxRoute(ctx.terminal, { complexOf: complexKeyOf(sim), from: deplaneArea, goals: claimsOf(linked) });
        }
        // 手荷物は荷下ろし作業で受取所へ運ばれ、ベルトに空きがあれば流れる（baggage.ts）
        if (r) p.claimAreaId = r.areas[r.areas.length - 1]!;
      }
    });
  }
  if (p.deplaneRemaining <= 0) return;
  const rate = gateProfile(sim, gateId, ac.typeId).deplanePerMin;
  p.deplaneAcc += rate / 60;
  withRng(state, (rng) => {
    while (p.deplaneRemaining > 0) {
      // 乗継分は先に降機する（フェーズ 4 §5.4）。大きさ・手荷物は専用の乱数で決める
      const xferEntry = nextTransferEntry(state, f);
      if (xferEntry) {
        const advanced = withTransferRng(state, p, f.id, (trng) => {
          const size = Math.min(p.deplaneRemaining, xferEntry.remaining, 1 + Math.floor(trng.next() * MAX_GROUP_SIZE));
          if (p.deplaneAcc < size) return false;
          p.deplaneAcc -= size;
          p.deplaneRemaining -= size;
          p.deplaned += size;
          state.paxStats.deplaned += size;
          onPaxDeplaned(sim, f, size);
          let bags = 0;
          for (let i = 0; i < size; i++) if (trng.next() < BAG_PROB) bags++;
          addTransferGroup(sim, f, xferEntry, size, bags, gateId, trng);
          return true;
        });
        if (!advanced) break;
        continue;
      }
      const size = Math.min(p.deplaneRemaining, 1 + Math.floor(rng.next() * MAX_GROUP_SIZE));
      if (p.deplaneAcc < size) break;
      p.deplaneAcc -= size;
      p.deplaneRemaining -= size;
      p.deplaned += size;
      state.paxStats.deplaned += size;
      onPaxDeplaned(sim, f, size);
      const access = gateId ? ctx.terminal.gates[gateId] : undefined;
      let bags = 0;
      for (let i = 0; i < size; i++) if (rng.next() < BAG_PROB) bags++;
      // フェーズ 4 §4.4: 国際の到着は 入国審査 →（手荷物があれば）受取 → 税関 → 出口
      const intl = f.routeType === 'international';
      const deplaneArea = intl ? (access?.deplaneIntl ?? null) : (access?.deplane ?? null);
      const steps: PaxStep[] = intl
        ? ['immigration', ...(bags > 0 && p.claimAreaId ? ['claim' as const] : []), 'customs', 'exit']
        : bags > 0 && p.claimAreaId ? ['claim', 'exit'] : ['exit'];
      const id = nextId(state, 'pg');
      const g: PaxGroup = {
        id,
        flightId: f.id,
        direction: 'arrival',
        // 到着側は便のゲートが決めたターミナルだけを使う。ゲート未割当て時は
        // 出発用の既定ターミナルへ流さず、降機口なしとして stranded にする。
        terminalId: access?.terminalId ?? null,
        count: size,
        bags,
        state: 'walking',
        steps,
        stepIndex: 0,
        area: deplaneArea,
        route: [],
        legProgress: 0,
        legLength: 0,
        facility: null,
        serviceUntil: null,
        appearAt: state.now,
        finishedAt: null,
        securityCleared: false,
        ...(needsStepFreeRoute(state.seed, id) ? { stepFree: true } : {}),
        boardedGate: null,
        waitSec: 0,
        walkSec: 0,
        reason: null,
        retryAt: 0,
      };
      registerGroup(state, g);
      arrivalBags(sim, g, ac.id);
      if (p.bus && gateId && deplaneArea) {
        // スポットでランプバスを待つ（降機口へはバスが運ぶ）
        g.state = 'waitingBus';
        setGroupArea(sim.state, g, null);
      } else if (!g.area) {
        // 降機口がない（ゲートなし・到着通路なし）: 到達不能として記録する
        g.state = 'stranded';
        g.reason = 'unreachable';
      } else {
        planStep(sim, g);
      }
    }
  });
}

// ---------------------------------------------------------------- グループ

/**
 * エリアに接続する運用中ポータルがあれば、そのアクセス区間を返す（5-16 T5）。
 * 区間の長さは交通施設とターミナル建物の最短タイル距離から決定的に求める。
 * ポータルがない空港では常に null（従来の移動と同一）。
 */
function portalLegFor(sim: Simulation, areaId: string, phase: 'enter' | 'exit'): PaxGroup['accessLeg'] | null {
  const layout = sim.ctx.layout;
  const area = layout.terminalAreas[areaId];
  if (!area) return null;
  const terminal = layout.facilities[area.terminalId];
  if (!terminal) return null;
  for (const portal of sortedValues(layout.portals ?? {})) {
    if (portal.areaId !== areaId || portal.buildState !== 'operational') continue;
    const facility = layout.facilities[portal.facilityId];
    if (!facility || (facility.buildState ?? 'operational') !== 'operational') continue;
    let minDist = Number.POSITIVE_INFINITY;
    for (const a of facilityTiles(facility)) for (const b of facilityTiles(terminal)) {
      minDist = Math.min(minDist, Math.abs(a.x - b.x) + Math.abs(a.y - b.y));
    }
    if (!Number.isFinite(minDist)) continue;
    return { facilityId: facility.id, portalId: portal.id, areaId, lengthM: Math.max(TILE_M, minDist * TILE_M), phase };
  }
  return null;
}

/**
 * ポータル区間の歩行を開始する（5-16 T5/T8）。
 * 集約アクセスは同じ区間（交通施設→入口）の徒歩分を walkMin として既に walkSec へ
 * 課金しているため、実歩行する場合はその分を相殺し、二重に数えない。
 * 出現時刻（appearAt）に折り込み済みの遅れ分は遡って取り消さない（入口選択前に
 * ポータルの有無が確定せず、処理順を変えると乱数消費順が全シナリオに波及するため）。
 * あわせて Portal 通過人数を記録する（人数・容量・料金の計上は集約側の1回だけ）。
 */
function beginPortalLeg(sim: Simulation, g: PaxGroup, leg: NonNullable<PaxGroup['accessLeg']>): void {
  const acc = sim.state.access;
  if (acc && g.accessDone && g.mode) {
    g.walkSec = Math.max(0, g.walkSec - Math.round((acc.walkMin[g.mode] ?? 0) * 60));
  }
  recordPortalPassage(sim.state, leg.portalId, leg.phase, g.count);
  g.accessLeg = leg;
  g.legLength = leg.lengthM;
  g.legProgress = 0;
  g.state = 'accessWalk';
}

function stepGroup(sim: Simulation, g: PaxGroup, occupancy: Map<string, number>): void {
  const { state } = sim;
  switch (g.state) {
    case 'toAirport':
      if (state.now >= g.appearAt) {
        const f = state.flights[g.flightId]!;
        if (f.pax.boarding === 'closed') return; // 締切後は closeBoarding が処理済み
        if (!g.terminalId) {
          g.state = 'stranded';
          g.reason = 'noGate';
          return;
        }
        // 空港アクセス: 交通手段の制約（満車・混雑・満員）と徒歩で遅れることがある
        if (state.access && !g.accessDone) {
          const delay = accessDeparture(sim, g);
          if (delay > 0) {
            g.appearAt = state.now + delay;
            return;
          }
        }
        const model = sim.ctx.terminal;
        const entrancesOf = (terminalIds: readonly string[]) =>
          terminalIds.flatMap((t) => model.byTerminal[t] ?? []).filter(
            (id) => model.areas[id]!.kind === 'entrance' && !isClosed(state, id),
          );
        const ownEntrances = entrancesOf([g.terminalId!]);
        // 入口を持たないサテライト等の旅客は、リンク複合体の入口から入る（自ターミナル優先）
        const linkedTerminalIds = serviceTerminalIds(sim, g.terminalId).filter((t) => t !== g.terminalId);
        const linkedEntrances = entrancesOf(linkedTerminalIds);
        if (ownEntrances.length === 0 && linkedEntrances.length === 0) {
          g.state = 'waitingFacility';
          g.retryAt = state.now + PAX_RETRY_SEC;
          return;
        }
        // 複数入口は、次の必須工程まで実際に歩ける入口だけから選ぶ。
        // 入口の並び順や距離だけで選ぶと、孤立した入口に旅客を流すことがある。
        const nextStep = g.steps.slice(g.stepIndex).find((step) => step !== 'shop' && step !== 'restroom');
        const targetsOf = (terminalIds: readonly string[]): string[] => nextStep === 'gate'
          ? [f.pax.gateId ? model.gates[f.pax.gateId]?.boarding : null].filter((id): id is string => !!id)
          : nextStep
            ? terminalIds.flatMap((t) => model.byTerminal[t] ?? []).filter((id) => model.areas[id]!.kind === STEP_KIND[nextStep])
            : [];
        const closed = new Set(state.closedAreas);
        const reachableFrom = (entrances: string[], targets: string[]): string[] => {
          const goals = new Map(targets.map((id) => [id, 0] as const));
          return goals.size > 0
            ? entrances.filter((id) => !!findPaxRoute(model, { complexOf: complexKeyOf(sim), from: id, goals, closed, uncleared: uncleared(g), stepFree: g.stepFree }))
            : entrances;
        };
        let reachable = reachableFrom(ownEntrances, targetsOf([g.terminalId!]));
        if (reachable.length === 0 && linkedEntrances.length > 0) {
          reachable = reachableFrom(linkedEntrances, targetsOf([...linkedTerminalIds, g.terminalId!]));
        }
        if (reachable.length === 0) {
          // 閉鎖が原因なら再開を待つ。構造的に接続されていない場合はすぐに到達不能として記録する。
          const allEntrances = [...ownEntrances, ...linkedEntrances];
          const allTargets = targetsOf([...linkedTerminalIds, g.terminalId!]);
          const goals = new Map(allTargets.map((id) => [id, 0] as const));
          const structurallyReachable = goals.size > 0 && allEntrances.some((id) => !!findPaxRoute(model, { complexOf: complexKeyOf(sim), from: id, goals, uncleared: uncleared(g), stepFree: g.stepFree }));
          if (structurallyReachable || allTargets.some((id) => serversOf(sim, id) === 0)) {
            g.state = 'waitingFacility';
            g.retryAt = state.now + PAX_RETRY_SEC;
          } else {
            g.state = 'stranded';
            g.reason = 'unreachable';
            // 5-13 T5: 入口の列挙型クエリは分類時に再現できないため、ここで完成待ちを判定する
            const future = sim.ctx.terminalFuture;
            if (future && allEntrances.some((id) => !!findPaxRoute(future, { complexOf: complexKeyOfLayout(sim.ctx.layout, { includeUnderConstruction: true }), from: id, goals, uncleared: uncleared(g), stepFree: g.stepFree }))) {
              markRoutePending(state, g.id);
            }
          }
          return;
        }
        const entrance = withRng(state, (rng) => reachable[rng.int(0, reachable.length - 1)]!);
        state.paxStats.spawned += g.count;
        // リンク先ターミナルの入口から入る場合は、現在地のターミナルへ所属を移し、
        // 本来の所属（ゲートのターミナル）は target に残す（不変条件 P6 の流儀）
        const entranceTerminal = model.areas[entrance]!.terminalId;
        if (entranceTerminal !== g.terminalId) {
          g.targetTerminalId = g.terminalId!;
          g.terminalId = entranceTerminal;
        }
        // 5-16 T5: 入口に運用中ポータルがあれば、交通施設から実際に歩いて入る
        const leg = portalLegFor(sim, entrance, 'enter');
        if (leg) {
          beginPortalLeg(sim, g, leg);
          return;
        }
        setGroupArea(sim.state, g, entrance);
        planStep(sim, g);
      }
      return;
    case 'accessWalk': {
      // ポータル区間の歩行（屋外のため混雑による減速なし。歩行時間は walkSec に記録する）
      g.legProgress += WALK_SPEED_MPS;
      g.walkSec++;
      if (g.legProgress >= g.legLength) {
        const leg = g.accessLeg!;
        if (leg.phase === 'enter') {
          setGroupArea(sim.state, g, leg.areaId);
          planStep(sim, g);
        } else {
          completeExit(sim, g);
        }
      }
      return;
    }
    case 'walking':
      if (g.route.some((areaId) => state.closedAreas.includes(areaId))) {
        planStep(sim, g);
        return;
      }
      walk(sim, g, occupancy);
      return;
    case 'queuing':
    case 'boardingQueue':
    case 'waitingTransport':
      if (g.terminalLinkWaitingId && state.now >= g.retryAt && g.route.length > 0) {
        g.state = 'walking';
        startLeg(sim, g);
      } else {
        g.waitSec++;
      }
      return;
    case 'waitingBus':
    case 'onBus':
      g.waitSec++;
      return;
    case 'waitingBaggage': {
      g.waitSec++;
      if (groupBagsOnBelt(state, g.id)) {
        g.state = 'inService';
        g.serviceUntil = state.now + PICKUP_SEC;
      }
      return;
    }
    case 'inService':
      // 手荷物の受け取り（施設キーなし）はここで終える。窓口の処理は stepFacility
      if (!g.facility && g.serviceUntil !== null && state.now >= g.serviceUntil) {
        g.serviceUntil = null;
        // 5-19 T12: カテゴリ集約の店舗利用の完了（売上記録とカウンタ解放）
        if (g.aggService) completeAggregateService(sim, g);
        if (g.steps[g.stepIndex] === 'claim') collectBags(sim, g.id);
        g.stepIndex++;
        planStep(sim, g);
      }
      return;
    case 'stranded':
    case 'waitingFacility':
      g.waitSec++;
      // 防御（1-07 / P-1）: ゲート未確定で空港に着いただけ（まだ建物に入っていない）の旅客は、ターミナルが決まっていれば入口へ戻す（旧版の進行中データにも効く）
      if (g.state === 'stranded' && !g.area && g.reason === 'noGate' && g.terminalId) {
        g.state = 'toAirport';
        g.reason = null;
        return;
      }
      if (state.now >= g.retryAt && g.area) planStep(sim, g);
      else if (state.now >= g.retryAt && g.state === 'waitingFacility' && !g.area) {
        g.state = 'toAirport';
      }
      return;
    case 'dwelling':
      if (state.now >= g.retryAt) planStep(sim, g);
      return;
    default:
      return;
  }
}

/**
 * サービス複合体: 運用中ターミナルリンクで自ターミナルと結ばれたターミナル群（自ターミナルを含む）。
 * サテライトのように入口・受取・出口を持たない建物の旅客が、本体の設備を使うための候補集合。
 * 複合体は候補を広げるだけで、実際に通れるかはエリアグラフの経路（findPaxRoute）が決める。
 * レイアウトはシミュレーション中不変なので ctx ごとに一度だけ導出する。
 */
const serviceComplexCache = new WeakMap<object, Map<string, string[]>>();
/** 経路探索の建物群の制約（R-07）に使うターミナル → 建物群の対応（不変条件 P6 と同じ定義） */
function complexKeyOf(sim: Simulation): ReadonlyMap<string, string> {
  return complexKeyOfLayout(sim.ctx.layout);
}

function serviceTerminalIds(sim: Simulation, terminalId: string | null): string[] {
  if (!terminalId) return [];
  let complexes = serviceComplexCache.get(sim.ctx.layout);
  if (!complexes) {
    complexes = terminalServiceComplexes(sim.ctx.layout);
    serviceComplexCache.set(sim.ctx.layout, complexes);
  }
  return complexes.get(terminalId) ?? [terminalId];
}

/** 現在のステップの目的地を決め、歩き出す（または並ぶ・待つ） */
/**
 * 5-13 T5: 現在モデルで構造的に届かない経路が、建設中リンクの完成後（将来モデル）では
 * 届くかどうか。届く場合は内訳分類用に「完成待ち」を記録するだけで、状態・理由は変えない。
 */
function markIfRoutePending(sim: Simulation, g: PaxGroup, from: string, goals: Map<string, number>, q: { uncleared?: boolean; stepFree?: boolean }): void {
  const future = sim.ctx.terminalFuture;
  if (!future || goals.size === 0) return;
  // 将来モデル（建設中リンクの完成後）では、建物群も建設中リンクを含めて作る（完成すればつながる建物は同じ建物群になる。R-07）
  const futureComplexOf = complexKeyOfLayout(sim.ctx.layout, { includeUnderConstruction: true });
  if (findPaxRoute(future, { complexOf: futureComplexOf, from, goals, uncleared: q.uncleared, stepFree: q.stepFree })) markRoutePending(sim.state, g.id);
}

function planStep(sim: Simulation, g: PaxGroup): void {
  const { state, ctx } = sim;
  const model = ctx.terminal;
  releaseUnstartedTransportReservation(sim, g);
  const step = g.steps[g.stepIndex];
  const closed = new Set(state.closedAreas);
  g.route = [];
  if (!step || !g.area) return;

  if (step === 'gate') {
    planGate(sim, g, closed);
    return;
  }
  if (step === 'shop') {
    planShop(sim, g, closed);
    return;
  }
  if (step === 'lounge') {
    planLounge(sim, g, closed);
    return;
  }
  const kind = STEP_KIND[step]!;
  const ownIds = (model.byTerminal[g.terminalId ?? ''] ?? []).filter((id) => model.areas[id]!.kind === kind);
  // 候補は段階的に広げる: 自ターミナル → リンク複合体（サテライト対応）→ 乗継のみ全ターミナル（従来）。
  // 自ターミナルで経路が成立する限り従来と完全に同じ選択になる。複合体側の候補も、
  // 実際に歩ける経路がある場合だけが選ばれる（リンクのゾーン・方向・工事状態はモデルが反映済み）
  const linkedIds = serviceTerminalIds(sim, g.terminalId)
    .filter((t) => t !== g.terminalId)
    .flatMap((t) => model.byTerminal[t] ?? [])
    .filter((id) => model.areas[id]!.kind === kind);
  const tiers: string[][] = [ownIds];
  if (linkedIds.length > 0) tiers.push([...ownIds, ...linkedIds]);
  // 乗継グループは到着ターミナルに工程の設備がないとき、出発側のターミナルの設備も候補にする（連絡設備で移動する）
  if (g.transfer && ownIds.length === 0) {
    tiers.push(Object.values(model.byTerminal).flat().filter((id) => model.areas[id]!.kind === kind));
  }
  // 受取所は便ごとに決まっている
  let candidates: string[] = [];
  for (const tier of tiers) {
    candidates = step === 'claim' ? tier.filter((id) => id === state.flights[g.flightId]!.pax.claimAreaId) : tier;
    const usable = candidates.filter((id) => !closed.has(id) && (step === 'exit' || step === 'claim' || serversOf(sim, id) > 0));
    const goals = new Map(usable.map((id) => [id, step === 'exit' || step === 'claim' ? 0 : expectedWait(sim, id)] as const));
    const route = goals.size > 0 ? findPaxRoute(model, { complexOf: complexKeyOf(sim), from: g.area, goals, closed, uncleared: uncleared(g), stepFree: g.stepFree }) : null;
    if (route) {
      startRoute(sim, g, route.areas);
      return;
    }
  }
  if (step === 'restroom') {
    // トイレは任意
    g.stepIndex++;
    planStep(sim, g);
    return;
  }
  // 閉鎖が原因なら待機、構造的に行けないなら到達不能
  const ignoringClosure = candidates.length > 0 && findPaxRoute(model, { complexOf: complexKeyOf(sim), from: g.area, goals: new Map(candidates.map((id) => [id, 0] as const)), uncleared: uncleared(g), stepFree: g.stepFree });
  const outcome = ignoringClosure || candidates.some((id) => closed.has(id) || serversOf(sim, id) === 0) ? 'waitingFacility' : 'stranded';
  if (outcome === 'stranded' && g.area) {
    markIfRoutePending(sim, g, g.area, new Map(candidates.map((id) => [id, 0] as const)), { uncleared: uncleared(g), stepFree: g.stepFree });
  }
  setWaiting(state, g, outcome);
}

function planGate(sim: Simulation, g: PaxGroup, closed: Set<string>): void {
  const { state, ctx } = sim;
  const model = ctx.terminal;
  const f = state.flights[g.flightId]!;
  const gateId = f.pax.gateId;
  // フェーズ 4 §4.3: 国際の便は国際区域の搭乗口を使う
  const boarding = gateId ? (f.routeType === 'international' ? (model.gates[gateId]?.boardingIntl ?? null) : (model.gates[gateId]?.boarding ?? null)) : null;
  if (gateId && !boarding) {
    // ゲートに接する出発区域のエリアがない: 到達不能
    setWaiting(state, g, 'stranded');
    return;
  }
  if (boarding) {
    if (g.area === boarding) {
      if (f.pax.boarding === 'open') joinQueue(state, g, `gate:${gateId}`, 'boardingQueue');
      else dwell(state, g);
      return;
    }
    const route = findPaxRoute(model, { complexOf: complexKeyOf(sim), from: g.area!, goals: new Map([[boarding, 0]]), closed, stepFree: g.stepFree });
    if (route) {
      startRoute(sim, g, route.areas);
      return;
    }
    const structural = !findPaxRoute(model, { complexOf: complexKeyOf(sim), from: g.area!, goals: new Map([[boarding, 0]]), stepFree: g.stepFree });
    if (structural) markIfRoutePending(sim, g, g.area!, new Map([[boarding, 0]]), { stepFree: g.stepFree });
    setWaiting(state, g, structural ? 'stranded' : 'waitingFacility');
    return;
  }
  // ゲート未定: 出発区域の待合スペースで待つ（国際は出国審査の後の区域）
  const cur = model.areas[g.area!]!;
  if (cur.kind !== 'waiting') {
    const waitZone = f.routeType === 'international' ? 'departureIntl' : 'departure';
    const waitsOf = (terminalIds: readonly string[]) => new Map(
      terminalIds.flatMap((t) => model.byTerminal[t] ?? [])
        .filter((id) => model.areas[id]!.kind === 'waiting' && model.areas[id]!.zone === waitZone && !closed.has(id))
        .map((id) => [id, 0] as const),
    );
    // 自ターミナルの待合を優先し、届かなければリンク複合体の待合も使う（サテライト対応）
    let route = null as ReturnType<typeof findPaxRoute>;
    const ownWaits = waitsOf([g.terminalId ?? '']);
    if (ownWaits.size > 0) route = findPaxRoute(model, { complexOf: complexKeyOf(sim), from: g.area!, goals: ownWaits, closed, stepFree: g.stepFree });
    if (!route) {
      const linkedWaits = waitsOf(serviceTerminalIds(sim, g.terminalId).filter((t) => t !== g.terminalId));
      if (linkedWaits.size > 0) route = findPaxRoute(model, { complexOf: complexKeyOf(sim), from: g.area!, goals: linkedWaits, closed, stepFree: g.stepFree });
    }
    if (route && route.areas.length > 1) {
      startRoute(sim, g, route.areas);
      return;
    }
  }
  dwell(state, g);
}

/** ターミナル内の店舗・飲食店 */
function shopAreas(sim: Simulation, terminalId: string | null): string[] {
  const model = sim.ctx.terminal;
  return (model.byTerminal[terminalId ?? ''] ?? []).filter((id) => model.areas[id]!.kind === 'shop' || model.areas[id]!.kind === 'restaurant');
}

/** 店舗・飲食店に立ち寄る余裕（搭乗開始まで minSlackSec 以上）と、混雑（見込み待ち10分以内）を確かめて向かう。無理なら飛ばす */
function planShop(sim: Simulation, g: PaxGroup, closed: Set<string>): void {
  const { state } = sim;
  const f = state.flights[g.flightId]!;
  const slack = f.estimated - boardingLeadSec(sim, f) - state.now;
  // 5-19 T12: 空港運営モードの集約方式では、店舗単位の経路探索・キューを作らず
  // カテゴリ×ターミナルの集約 profile で利用を処理する（sim/serviceAggregate.ts）
  if (sim.serviceGranularity === 'aggregate') {
    const handled = planAggregateShopVisit(sim, g, closed, slack, () => {
      g.stepIndex++;
      planStep(sim, g);
    });
    if (handled) return;
  }
  const goals = new Map<string, number>();
  if (slack >= BALANCE.retail.minSlackSec) {
    for (const id of shopAreas(sim, g.terminalId)) {
      if (closed.has(id) || serversOf(sim, id) <= 0) continue;
      const w = expectedWait(sim, id);
      if (w <= 10 * 60) goals.set(id, w);
    }
  }
  const route = goals.size > 0 ? findPaxRoute(sim.ctx.terminal, { complexOf: complexKeyOf(sim), from: g.area!, goals, closed, uncleared: uncleared(g), stepFree: g.stepFree }) : null;
  if (route) {
    startRoute(sim, g, route.areas);
    return;
  }
  g.stepIndex++;
  planStep(sim, g);
}

/**
 * 利用資格のあるラウンジのエリア ID（自ターミナル＋サービス複合体）。
 * 資格の正本は serviceProfile の isLoungeEligible（保安後の出発区域・運用中・席数あり）。
 */
function loungeAreas(sim: Simulation, terminalId: string | null): string[] {
  if (!terminalId) return [];
  const terminals = new Set(serviceTerminalIds(sim, terminalId));
  return sim.ctx.service.facilities
    .filter((f) => terminals.has(f.terminalId) && isLoungeEligible(f))
    .map((f) => f.areaId);
}

/**
 * ラウンジへの滞留（5-19 2A の運営モード接続）。購買ではなく搭乗までの滞留先として扱い、
 * 滞在は搭乗開始まで。余裕が BALANCE.lounge.minSlackMin 未満、満席、経路なしの場合は
 * ステップを飛ばして従来どおり待合/ゲートで待つ（詳細モードのフォールバックと同じ）。
 */
function planLounge(sim: Simulation, g: PaxGroup, closed: Set<string>): void {
  const { state } = sim;
  const f = state.flights[g.flightId]!;
  const slack = f.estimated - boardingLeadSec(sim, f) - state.now;
  // 滞在希望時間は利用が確定した時点で1回だけ引く（再計画では引き直さない。PAX-4）
  const dwellSec = (): number => (g.plannedDwellSec ??= drawLoungeDwellSec(sim, g));
  if (sim.serviceGranularity === 'aggregate') {
    const handled = planAggregateLoungeVisit(sim, g, closed, slack, () => {
      g.stepIndex++;
      planStep(sim, g);
    }, dwellSec);
    if (handled) return;
  }
  const skip = (): void => {
    g.stepIndex++;
    planStep(sim, g);
  };
  if (slack < BALANCE.lounge.minSlackMin * 60) {
    skip();
    return;
  }
  const goals = new Map<string, number>();
  for (const id of loungeAreas(sim, g.terminalId)) {
    if (closed.has(id)) continue;
    const a = sim.ctx.layout.terminalAreas[id];
    if (!a) continue;
    const load = facilityLoad(state, id);
    // 席は人数ベースで数える（詳細モードの席占有と同じ）。空きがグループ人数未満なら対象外
    if (loungeSeats(a.props) - load.inService - load.queued >= g.count) goals.set(id, 0);
  }
  const route = goals.size > 0 ? findPaxRoute(sim.ctx.terminal, { complexOf: complexKeyOf(sim), from: g.area!, goals, closed, uncleared: uncleared(g), stepFree: g.stepFree }) : null;
  if (route) {
    dwellSec();
    startRoute(sim, g, route.areas);
    return;
  }
  skip();
}

const uncleared = (g: PaxGroup): boolean => g.direction === 'departure' && !g.securityCleared;

function dwell(state: SimState, g: PaxGroup): void {
  g.state = 'dwelling';
  g.retryAt = state.now + PAX_RETRY_SEC;
}

function setWaiting(state: SimState, g: PaxGroup, s: 'stranded' | 'waitingFacility'): void {
  g.state = s;
  g.retryAt = state.now + PAX_RETRY_SEC;
}

function startRoute(sim: Simulation, g: PaxGroup, areas: string[]): void {
  // 経路が所属ターミナルを出るなら、目的地のターミナルを targetTerminalId にする
  // （不変条件 P6 は「所属か target のどちらか」のターミナル内の経路だけを許す。
  //  ゲート変更後の再計画でも、リンク複合体をまたぐ経路でも、経路と target が常に一致するようにここで一元化する）
  const destTerminal = areas.length > 1 ? sim.ctx.terminal.areas[areas[areas.length - 1]!]?.terminalId : undefined;
  // P6 は建物群（サービス複合体）単位（R-07）。同じ建物群の中の移動では target を上書きしない
  // （ゲート変更で別の建物群のゲートを target にしたグループが、建物群の中の短い移動で target を失って不整合になるのを防ぐ）
  if (destTerminal && g.terminalId && destTerminal !== g.terminalId) {
    const key = complexKeyOf(sim);
    if ((key.get(destTerminal) ?? destTerminal) !== (key.get(g.terminalId) ?? g.terminalId)) g.targetTerminalId = destTerminal;
  }
  g.route = areas.slice(1);
  delete g.terminalLinkWaitingId;
  delete g.terminalLinkPaxAccumulated;
  delete g.replanAfterTerminalLink;
  if (g.route.length === 0) {
    arrive(sim, g);
    return;
  }
  g.state = 'walking';
  startLeg(sim, g);
}

function startLeg(sim: Simulation, g: PaxGroup): void {
  const link = linkBetween(sim.ctx.terminal, g.area!, g.route[0]!);
  g.legProgress = 0;
  g.legLength = link ? linkWalkLengthM(link) : 0;
  const transferLinkId = link?.transferLinkId;
  const transportId = transferLinkId ?? (link?.verticalTransportId ? `vertical:${link.verticalTransportId}` : undefined);
  if (!transportId) {
    delete g.terminalLinkId;
    delete g.terminalLinkReservedHour;
    delete g.terminalLinkWaitingId;
    delete g.terminalLinkPaxAccumulated;
    return;
  }
  if (g.terminalLinkId === transportId) return;
  if (g.terminalLinkWaitingId !== transportId) delete g.terminalLinkPaxAccumulated;
  const layoutLink = transferLinkId ? sim.ctx.layout.terminalLinks?.[transferLinkId] : undefined;
  if (transferLinkId && !layoutLink) {
    g.state = 'stranded';
    g.reason = 'unreachable';
    return;
  }
  const hour = Math.floor(sim.state.now / 3600);
  const runtime = sim.state.terminalTransit;
  if (!runtime || runtime.hour !== hour) {
    sim.state.terminalTransit = { hour, passengersByLink: {} };
  }
  const usage = sim.state.terminalTransit!.passengersByLink;
  const used = usage[transportId] ?? 0;
  const capacity = layoutLink
    ? terminalLinkCapacityPerHour(layoutLink)
    : link?.capacityPerHour ?? 1;
  const alreadyReserved = g.terminalLinkPaxAccumulated ?? 0;
  const remaining = Math.max(0, g.count - alreadyReserved);
  const available = Math.max(0, capacity - used);
  const reservedNow = g.count > capacity
    ? Math.min(remaining, available)
    : (alreadyReserved === 0 && g.count <= available ? g.count : 0);
  if (reservedNow > 0) {
    usage[transportId] = used + reservedNow;
    // 利用実績（5-03）: 時間帯別の人数を積む。未開始の解放では同じ時間帯の分だけ戻す
    recordLinkUsage(sim.state, transportId, hour % 24, reservedNow);
  }
  const totalReserved = alreadyReserved + reservedNow;
  if (totalReserved < g.count) {
    if (totalReserved > 0) g.terminalLinkPaxAccumulated = totalReserved;
    else delete g.terminalLinkPaxAccumulated;
    g.state = 'waitingTransport';
    g.terminalLinkWaitingId = transportId;
    g.retryAt = (hour + 1) * 3600;
    return;
  }
  g.terminalLinkId = transportId;
  g.terminalLinkReservedHour = hour;
  delete g.terminalLinkWaitingId;
  delete g.terminalLinkPaxAccumulated;
}

function releaseUnstartedTransportReservation(sim: Simulation, g: PaxGroup): void {
  if (g.legProgress > 0) return;
  if (!g.terminalLinkId) {
    delete g.terminalLinkPaxAccumulated;
    return;
  }
  const runtime = sim.state.terminalTransit;
  if (runtime && runtime.hour === g.terminalLinkReservedHour) {
    const used = runtime.passengersByLink[g.terminalLinkId] ?? 0;
    const remaining = Math.max(0, used - g.count);
    if (remaining > 0) runtime.passengersByLink[g.terminalLinkId] = remaining;
    else delete runtime.passengersByLink[g.terminalLinkId];
    unrecordLinkUsage(sim.state, g.terminalLinkId, g.terminalLinkReservedHour % 24, g.count);
  }
  delete g.terminalLinkId;
  delete g.terminalLinkReservedHour;
}

function walk(sim: Simulation, g: PaxGroup, occupancy: Map<string, number>): void {
  const { state, ctx } = sim;
  if (g.route.length === 0) {
    arrive(sim, g);
    return;
  }
  const next = g.route[0]!;
  const link = linkBetween(ctx.terminal, g.area!, next);
  if (!link) {
    planStep(sim, g);
    return;
  }
  // 次のエリアが閉鎖されたら、今いるエリアから経路を探し直す
  if (isClosed(state, next) && g.legProgress === 0) {
    planStep(sim, g);
    return;
  }
  const here = ctx.terminal.areas[g.area!]!;
  const crowd = (occupancy.get(here.id) ?? 0) / here.capacity;
  const speed = WALK_SPEED_MPS * (crowd > 1 ? Math.max(0.3, 1 / crowd) : 1);
  g.legProgress += speed;
  g.walkSec++;
  if (g.legProgress >= g.legLength) {
    const completedTransfer = (link.transferLinkId ?? (link.verticalTransportId ? `vertical:${link.verticalTransportId}` : undefined)) === g.terminalLinkId;
    // 乗継グループが連絡設備を通ったら利用実績に数える（フェーズ 4 §5.6）
    if (g.transfer && link.transferLinkId) {
      const hs = hubStatsOf(state);
      hs.byLink[link.transferLinkId] = (hs.byLink[link.transferLinkId] ?? 0) + g.count;
    }
    setGroupArea(sim.state, g, next);
    const nextTerminal = ctx.terminal.areas[next]?.terminalId;
    if (nextTerminal && nextTerminal !== g.terminalId) {
      g.terminalId = nextTerminal;
      if (g.targetTerminalId === nextTerminal) delete g.targetTerminalId;
    }
    g.route.shift();
    if (completedTransfer) {
      delete g.terminalLinkId;
      delete g.terminalLinkReservedHour;
    }
    if (completedTransfer && g.replanAfterTerminalLink) {
      delete g.replanAfterTerminalLink;
      // 連絡設備の歩行中に遅らせたゲート変更の target を、ここで新しいゲートのターミナルへ反映する
      // （遅らせている間は旧い target を残していた。反映しないと再計画で到達不能になったグループの target が旧いままになり P6 に抵触する。R-07）
      const f = state.flights[g.flightId];
      if (f && f.direction === 'departure') {
        const target = gateChangeTerminal(sim, f.pax.gateId);
        if (target && target !== g.terminalId) g.targetTerminalId = target;
        else delete g.targetTerminalId;
      }
      g.route = [];
      planStep(sim, g);
      return;
    }
    // 保安検査を通らずに出発区域へ入らないことは不変条件 P4 で検査する
    if (g.route.length === 0) arrive(sim, g);
    else startLeg(sim, g);
  }
}

/** 目的地に着いた: 並ぶ / 受け取りを待つ / 退出する */
function arrive(sim: Simulation, g: PaxGroup): void {
  const { state } = sim;
  const step = g.steps[g.stepIndex];
  g.route = [];
  switch (step) {
    case 'checkIn':
    case 'security':
    case 'shop':
    case 'lounge':
    case 'restroom':
    case 'emigration':
    case 'immigration':
    case 'customs':
    case 'transferSecurity':
      joinQueue(state, g, g.area!, 'queuing');
      return;
    case 'gate':
      planGate(sim, g, new Set(state.closedAreas));
      return;
    case 'claim':
      g.state = 'waitingBaggage';
      return;
    case 'exit':
      // 空港アクセス: タクシー・バス・鉄道は乗り場で待ってから退出する
      if (state.access && !g.accessDone && accessArrival(sim, g)) return;
      // 5-16 T5: 出口に運用中ポータルがあれば、交通施設まで実際に歩いて退出する
      if (g.area) {
        const leg = portalLegFor(sim, g.area, 'exit');
        if (leg) {
          beginPortalLeg(sim, g, leg);
          return;
        }
      }
      completeExit(sim, g);
      return;
    default:
      return;
  }
}

/** 到着グループの退出を確定する（出口、またはアクセスの乗り場で乗車したとき） */
export function completeExit(sim: Simulation, g: PaxGroup): void {
  const { state } = sim;
  const f = state.flights[g.flightId]!;
  g.state = 'exited';
  g.finishedAt = state.now;
  setGroupArea(sim.state, g, null);
  f.pax.exited += g.count;
  finish(state, g);
  state.paxStats.exited += g.count;
  bumpFlightPax(state, g.flightId);
}

function joinQueue(state: SimState, g: PaxGroup, key: string, s: 'queuing' | 'boardingQueue'): void {
  const fac = facility(state, key);
  fac.queue.push(g.id);
  noteFacilityJoin(state, key);
  g.facility = key;
  g.state = s;
  // 5-21: 工程別の待ちを切り出すため、行列に入った時点の累積待ちを記録する
  if (isProcessStep(g.steps[g.stepIndex])) markProcessQueueJoin(state, g.id, g.waitSec);
  const queued = fac.queue.reduce((sum, id) => sum + (state.paxGroups[id]?.count ?? 0), 0);
  fac.maxQueue = Math.max(fac.maxQueue, queued);
}

function leaveFacility(state: SimState, g: PaxGroup): void {
  if (!g.facility) return;
  const key = g.facility;
  const fac = state.facilities[key];
  if (fac) {
    fac.queue = fac.queue.filter((id) => id !== g.id);
    fac.inService = fac.inService.filter((id) => id !== g.id);
  }
  g.facility = null;
  g.serviceUntil = null;
  noteFacilityLeave(state, key);
}

function finish(state: SimState, g: PaxGroup): void {
  state.paxStats.waitTotal += g.waitSec * g.count;
  state.paxStats.walkTotal += g.walkSec * g.count;
  state.paxStats.finished += g.count;
  // 5-23: Door-to-Door 所要時間の記録（完了した旅客だけ）
  recordJourneyFinish(state, g);
}

// ---------------------------------------------------------------- 施設（待ち行列）

function stepFacility(sim: Simulation, key: string): void {
  const { state } = sim;
  const fac = state.facilities[key]!;
  // 処理の完了
  for (const id of [...fac.inService]) {
    const g = state.paxGroups[id]!;
    if (state.now < g.serviceUntil!) continue;
    fac.inService = fac.inService.filter((x) => x !== id);
    g.facility = null;
    g.serviceUntil = null;
    if (key.startsWith('gate:') && state.flights[g.flightId]!.pax.bus) {
      // バスゲート: 搭乗券の確認を終えたらランプバスを待つ（搭乗済みになるのはスポットで降車したとき）
      g.state = 'waitingBus';
      g.boardedGate = key.slice('gate:'.length);
      continue;
    }
    if (key.startsWith('gate:')) {
      const f = state.flights[g.flightId]!;
      g.state = 'boarded';
      g.boardedGate = key.slice('gate:'.length);
      g.finishedAt = state.now;
      setGroupArea(sim.state, g, null);
      if (g.transfer) hubStatsOf(state).connected += g.count;
      f.pax.boarded += g.count;
      state.paxStats.boarded += g.count;
      finish(state, g);
      bumpFlightPax(state, g.flightId);
      continue;
    }
    const area = sim.ctx.terminal.areas[key];
    if (area?.kind === 'security') g.securityCleared = true;
    // 乗継保安検査を出たら保安検査済みとして扱う（フェーズ 4 §5.4）
    if (area?.kind === 'transferSecurity') g.securityCleared = true;
    // フェーズ 4 §4.4: 審査・税関を通ったら印を付ける（不変条件 C1・C2 の根拠）
    if (area?.kind === 'emigration') (g.ciq ??= {}).emigration = true;
    if (area?.kind === 'immigration') (g.ciq ??= {}).immigration = true;
    if (area?.kind === 'customs') (g.ciq ??= {}).customs = true;
    if (area?.kind === 'checkIn') checkInBags(sim, g, key);
    if (area?.kind === 'shop' || area?.kind === 'restaurant') onShopDone(sim, g, area.kind);
    // ラウンジ滞在の完了（実績はカテゴリ単位の利用記録へ。売上は持たない）
    if (area?.kind === 'lounge') completeLoungeStay(sim, g);
    g.stepIndex++;
    planStep(sim, g);
  }

  const servers = serversOf(sim, key);
  if (servers === 0 && !key.startsWith('gate:')) {
    // 閉鎖・窓口0: 並んでいる旅客は他の施設へ迂回するか、その場で待機する
    for (const id of [...fac.queue]) {
      const g = state.paxGroups[id]!;
      leaveFacility(state, g);
      planStep(sim, g);
    }
    return;
  }
  if (key.startsWith('gate:')) {
    const gateId = key.slice('gate:'.length);
    // 搭乗中でない便の旅客は並ばせない（締切は closeBoarding が処理）
    fac.queue = fac.queue.filter((id) => {
      const g = state.paxGroups[id]!;
      const ok = state.flights[g.flightId]!.pax.boarding === 'open' && state.flights[g.flightId]!.pax.gateId === gateId;
      if (!ok && g.state === 'boardingQueue') {
        g.facility = null;
        dwell(state, g);
      }
      return ok;
    });
  }
  // 処理の開始（窓口数まで）
  while (fac.inService.length < servers && fac.queue.length > 0) {
    const id = fac.queue.shift()!;
    const g = state.paxGroups[id]!;
    fac.inService.push(id);
    g.state = 'inService';
    g.serviceUntil = state.now + serviceSec(sim, key, g);
    fac.served += g.count;
    fac.waitTotal += g.waitSec * g.count;
    // 5-21: 工程別の処理実績（最混雑 60 分の集計用）
    const step = g.steps[g.stepIndex];
    if (isProcessStep(step)) recordProcessStart(state, step, g.id, g.count, g.waitSec, state.now, sim.ctx.terminal.areas[key]?.terminalId ?? '');
    // ラウンジ滞在の開始（実績記録。カテゴリキーは所属ターミナル単位）
    if (sim.ctx.terminal.areas[key]?.kind === 'lounge') {
      noteLoungeStayStart(sim, g, `${sim.ctx.terminal.areas[key]!.terminalId}|lounge`);
    }
  }
}

function serviceSec(sim: Simulation, key: string, g: PaxGroup): number {
  if (key.startsWith('gate:')) {
    if (sim.state.flights[g.flightId]!.pax.bus) return Math.max(1, Math.round(BUS_GATE_SEC_PER_PAX * g.count));
    const flight = sim.state.flights[g.flightId]!;
    const per = gateProfile(sim, key.slice('gate:'.length), sim.state.aircraft[flight.aircraftId]?.typeId ?? '').boardSecPerPax;
    return Math.max(1, Math.round(per * g.count));
  }
  const a = sim.ctx.terminal.areas[key]!;
  if (a.kind === 'restroom') return RESTROOM_SEC;
  if (a.kind === 'shop') return BALANCE.retail.shopSec;
  if (a.kind === 'restaurant') return BALANCE.retail.restaurantSec;
  // ラウンジの滞在は min(滞在希望時間, 搭乗開始までの余裕)（最低 30 秒。PAX-4。
  // 希望時間が無いグループ＝旧セーブ等は従来どおり搭乗開始まで）
  if (a.kind === 'lounge') {
    const f = sim.state.flights[g.flightId]!;
    const remain = f.estimated - boardingLeadSec(sim, f) - sim.state.now;
    return Math.max(30, g.plannedDwellSec === undefined ? remain : Math.min(g.plannedDwellSec, remain));
  }
  return withRng(sim.state, (rng) => Math.max(1, Math.round(g.count * perPaxSec(sim, key) * (0.8 + rng.next() * 0.4))));
}

// ---------------------------------------------------------------- ランプバス（sim/apronBus.ts から呼ぶ）

/** 出発旅客がスポットでバスを降りて搭乗済みになる */
export function finishBusBoarded(sim: Simulation, g: PaxGroup): void {
  const { state } = sim;
  const f = state.flights[g.flightId]!;
  g.state = 'boarded';
  g.finishedAt = state.now;
  setGroupArea(sim.state, g, null);
  delete g.busTrip;
  if (g.transfer) hubStatsOf(state).connected += g.count;
  f.pax.boarded += g.count;
  state.paxStats.boarded += g.count;
  finish(state, g);
  bumpFlightPax(state, g.flightId);
}

/** 到着旅客がバスを降りて、降機口から手荷物受取・出口へ歩き出す */
export function releaseBusArrival(sim: Simulation, g: PaxGroup, gateId: string): void {
  delete g.busTrip;
  const area = sim.ctx.terminal.gates[gateId]?.deplane ?? null;
  if (!area) {
    g.state = 'stranded';
    g.reason = 'unreachable';
    setGroupArea(sim.state, g, null);
    return;
  }
  setGroupArea(sim.state, g, area);
  g.state = 'walking';
  planStep(sim, g);
}

/** 乗車中・乗車待ちだった旅客を乗車待ちに戻す（バスの故障・配車のやり直し）。出発はバスゲートの搭乗口、到着はスポット */
export function returnToBusQueue(sim: Simulation, g: PaxGroup, depGateId: string | null): void {
  delete g.busTrip;
  g.state = 'waitingBus';
  setGroupArea(sim.state, g, depGateId ? (sim.ctx.terminal.gates[depGateId]?.boarding ?? null) : null);
}

// ---------------------------------------------------------------- 施設の閉鎖

export function setAreaClosed(sim: Simulation, areaId: string, closed: boolean): boolean {
  const { state } = sim;
  if (!sim.ctx.terminal.areas[areaId]) return false;
  const set = new Set(state.closedAreas);
  if (closed) set.add(areaId);
  else set.delete(areaId);
  state.closedAreas = [...set].sort(compareIds);
  log(state, { t: state.now, kind: closed ? 'areaClosed' : 'areaOpened', note: areaId });
  return true;
}

/** 施設キーの待ち人数・処理中人数 */
export function facilityLoad(state: SimState, key: string): { queued: number; inService: number } {
  const f = state.facilities[key];
  const sum = (ids: string[]) => ids.reduce((s, id) => s + (state.paxGroups[id]?.count ?? 0), 0);
  return { queued: sum(f?.queue ?? []), inService: sum(f?.inService ?? []) };
}
