import { cleanPlaceName } from '../api/places';
import { cropName, labelOf, useAnalysisScope, useMeta } from '../app/context';
import type { FieldPlan } from '../app/plan';
import type { Analysis, CalendarHazard, CoverState, EvidenceKind, Gap, LocalReview, Rotation, Score, ScoreId } from '../api/types';
import {
  CHANGE_LEVEL_WORDS,
  EVIDENCE_WORDS,
  HEAT_WORDS,
  NULL_REASON_WORDS,
  PRIORITY_WORDS,
  RAIN_WORDS,
  REMINDER,
  REVIEWER_WORDS,
  RISK_SUBJECT,
  RISK_WORDS,
  SCORE_WORDS,
  WATER_OPTIONS,
} from '../content/copy';
import { describeYear, monthlyRisk, yearsOf } from '../lib/calendar';
import { allFigures, coveredCount, tallyEvidence } from '../lib/evidence';
import { formatDay, formatHectares, formatWhole, joinList, monthSpanWords, numberWord, sentenceCase } from '../lib/format';
import { areaHa, centroid } from '../lib/geo';
import { Logo } from '../shell/Logo';
import { alternativesOf, bestOf, byRank, cameOutBest, currentOf, physicalWords, reasonSentence, scoreOf, shortName, verdictOf } from './reading';

interface PrintReportProps {
  field: FieldPlan;
  analysis: Analysis;
  placeLabel: string;
}

const ALL_SCORES: ScoreId[] = ['economics', 'water_balance', 'soil_health', 'erosion', 'climate_risk', 'pest_break'];
const EVIDENCE_ORDER: EvidenceKind[] = ['satellite_observation', 'ground_observation', 'soil_survey_baseline', 'model_output'];
const FAILURE_CAUSE_WORDS = { frost: 'frost', heat: 'heat', water: 'drought' } as const;
const FAILURE_CAUSES = ['frost', 'heat', 'water'] as const;
const DRIVER_SHORT: Record<string, string> = {
  weather_variability: 'year-to-year weather',
  soil_properties: 'soil water-holding capacity',
  crop_parameters: 'sowing dates and crop traits',
  rainfall_source_disagreement: 'differences between rainfall records',
};

const whole = (value: number) => Math.round(value);

function formatCoords(lat: number, lon: number): string {
  const ns = lat >= 0 ? `${lat.toFixed(2)}°N` : `${Math.abs(lat).toFixed(2)}°S`;
  const ew = lon >= 0 ? `${lon.toFixed(2)}°E` : `${Math.abs(lon).toFixed(2)}°W`;
  return `${ns}, ${ew}`;
}

function closeCallLabel(analysis: Analysis, currentId: string): string {
  const level = analysis.close_call?.rotation_ids;
  if (!level) return 'Best fit for your field';
  if (level.includes(currentId)) return 'About as good as what you grow now';
  return `${sentenceCase(numberWord(level.length))} rotations fit about equally`;
}

/** Compact, farmer-readable figure for tables and bullet comparisons. */
function formatCompactScore(score: Score | undefined, currency: Analysis['currency']): string {
  if (!score) return 'Not available';
  if (score.physical && score.physical.value !== null) {
    const val = Math.round(score.physical.value).toLocaleString('en-US');
    const unit = score.physical.unit;
    if (unit === `${currency.code}/ha/yr`) {
      return currency.code === 'USD' ? `$${val} / ha / yr` : `${val} ${currency.code} / ha / yr`;
    }
    if (unit === 'mm/yr') return `${val} mm / yr`;
    if (unit === 'weeks/yr') return `${val} ${Math.abs(Math.round(score.physical.value)) === 1 ? 'week' : 'weeks'} / yr`;
    if (unit === 'days/yr') return `${val} ${Math.abs(Math.round(score.physical.value)) === 1 ? 'day' : 'days'} / yr`;
    const full = physicalWords(score, currency);
    if (full) return full;
  }
  if (score.value !== null) return `${whole(score.value)} / 100`;
  return score.null_reason ? NULL_REASON_WORDS[score.null_reason] : 'Not available';
}

function conciseDoubt(analysis: Analysis): string | null {
  const main = [...analysis.uncertainty.drivers].filter((d) => d.share !== null).sort((a, b) => (b.share ?? 0) - (a.share ?? 0))[0];
  if (!main || main.share === null) return null;
  const label = DRIVER_SHORT[main.id] ?? main.label.toLowerCase();
  return `Main uncertainty: ${label} (${Math.round(main.share * 100)}%).`;
}

function summarizeFailures(rotation: Rotation, driestOnly: boolean): string | null {
  const parts = rotation.crop_fit.flatMap((fit) => {
    const { failure } = fit;
    if (!failure) return [];
    const span = driestOnly ? `${failure.years_total} dry yrs` : `${failure.years_total} yrs`;
    if (failure.years_failed === 0) return [`${fit.crop_name}: 0/${span}`];
    const causes = FAILURE_CAUSES.filter((cause) => failure.by_cause[cause]);
    const why =
      causes.length === 0
        ? ''
        : causes.length === 1
          ? `, ${FAILURE_CAUSE_WORDS[causes[0]]}`
          : `, ${causes.map((c) => `${failure.by_cause[c]} ${FAILURE_CAUSE_WORDS[c]}`).join(' + ')}`;
    return [`${fit.crop_name}: ${failure.years_failed}/${span} failed (${why.replace(/^, /, '')})`];
  });
  return parts.length > 0 ? parts.join(' · ') : null;
}

function collectUniqueReviews(rotations: Rotation[]): LocalReview[] {
  const seen = new Set<string>();
  const out: LocalReview[] = [];
  for (const rotation of rotations) {
    for (const review of rotation.local_review) {
      if (!seen.has(review.topic)) {
        seen.add(review.topic);
        out.push(review);
      }
    }
  }
  return out;
}

function collectKeyGaps(analysis: Analysis): Gap[] {
  const seen = new Set<string>();
  const out: Gap[] = [];
  const all = [...analysis.rotations.flatMap((rotation) => rotation.gaps), ...analysis.gaps];
  for (const gap of all) {
    if (gap.dataset_id !== null && gap.affects.length === 0) continue;
    if (!seen.has(gap.id)) {
      seen.add(gap.id);
      out.push(gap);
    }
  }
  return out;
}

/** Dedicated, compact bullet-point field report rendered only when printing for the farmer or agronomist. */
export function PrintReport({ field, analysis, placeLabel }: PrintReportProps) {
  const meta = useMeta();
  const { crops } = useAnalysisScope();
  const [lon, lat] = centroid(field.geometry);
  const title = cleanPlaceName(field.name) ?? (placeLabel || 'Your field');
  const subtitle = placeLabel && placeLabel !== title ? placeLabel : null;

  const current = currentOf(analysis);
  const best = bestOf(analysis);
  const alternatives = alternativesOf(analysis);
  const orderedRotations = [current, ...alternatives];

  const stateWords = (state: CoverState) => labelOf(meta.cover_states, state);
  const cropWords = (id: string | null) => cropName(crops, id);
  const calendarLines = (rotation: Rotation): string => {
    const years = yearsOf(rotation.cover_calendar.cells);
    return years
      .map((months, index) => (years.length > 1 ? `Yr ${index + 1}: ${describeYear(months, stateWords, cropWords)}` : describeYear(months, stateWords, cropWords)))
      .join(' ');
  };

  const rankedWeights = [...analysis.weights].filter((weight) => weight.rank !== null).sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
  const priorityRankByScore = new Map<ScoreId, number>();
  for (const item of rankedWeights) {
    if (item.rank !== null) priorityRankByScore.set(item.score_id, item.rank);
  }
  const orderedScoreIds: ScoreId[] = [...rankedWeights.map((item) => item.score_id), ...ALL_SCORES.filter((id) => !priorityRankByScore.has(id))];

  const waterOption = WATER_OPTIONS.find((opt) => opt.value === analysis.request.farmer.water_availability)?.label ?? analysis.request.farmer.water_availability;
  const rainStep = analysis.request.scenario?.rainfall ?? 'normal';
  const heatStep = analysis.request.scenario?.temperature ?? 'normal';
  const scenarioIsNormal = rainStep === 'normal' && heatStep === 'normal';
  const driestOnly = rainStep !== 'normal';

  const waterScoreNow = scoreOf(current, 'water_balance');
  const waterNowWords = formatCompactScore(waterScoreNow, analysis.currency);
  const bareNow = current.cover_calendar.bare_weeks_per_year;
  const bareNowWords = bareNow.value !== null ? formatWhole(bareNow.value, bareNow.unit) : NULL_REASON_WORDS[bareNow.null_reason ?? 'not_configured'];
  const measuredEt = analysis.field_evidence.find((item) => item.kind === 'evapotranspiration' && item.quantity.value !== null);

  const baselineOrigin =
    current.baseline?.baseline_source === 'cdl_derived'
      ? current.baseline.farmer_confirmed
        ? 'confirmed from cropland map'
        : 'from cropland map'
      : 'farmer-entered';

  const riskRows = meta.calendar_hazards.map((hazard) => {
    const id = hazard.id as CalendarHazard;
    const levels = monthlyRisk(current.risk_calendar.cells, id).map((month) => month.level ?? 0);
    const highMonths = levels.flatMap((lvl, m) => (lvl === 2 ? [m] : []));
    const someMonths = levels.flatMap((lvl, m) => (lvl === 1 ? [m] : []));
    return { id, label: RISK_WORDS[id] ?? hazard.label, highMonths, someMonths };
  });
  const activeRisks = riskRows.filter((row) => row.highMonths.length > 0 || row.someMonths.length > 0);
  const quietRisks = riskRows.filter((row) => row.highMonths.length === 0 && row.someMonths.length === 0);
  const totalRiskyMonths = riskRows.reduce((sum, row) => sum + row.highMonths.length + row.someMonths.length, 0);
  const mainRisk =
    activeRisks.length > 0
      ? activeRisks.reduce((a, b) => (b.highMonths.length + b.someMonths.length > a.highMonths.length + a.someMonths.length ? b : a))
      : null;

  const reviews = collectUniqueReviews(byRank(analysis));
  const gaps = collectKeyGaps(analysis);
  const covered = coveredCount(analysis.datasets);
  const tally = tallyEvidence(allFigures(analysis));
  const evidenceParts = EVIDENCE_ORDER.filter((kind) => tally.counts[kind] > 0).map((kind) => `${tally.counts[kind]} ${EVIDENCE_WORDS[kind].toLowerCase()}`);

  const reportDate = analysis.created_at ? formatDay(analysis.created_at.slice(0, 10)) : null;

  return (
    <article className="print-report" aria-label={`Field report for ${title}`}>
      <header className="print-report__header">
        <div className="print-report__brand-row">
          <div className="print-report__brand">
            <Logo theme="light" size={24} />
            <span className="print-report__tag">Field Rotation Brief</span>
          </div>
          {reportDate && <p className="print-report__date">{reportDate}</p>}
        </div>
        <h1 className="print-report__title">{title}</h1>
        <p className="print-report__sub">
          {subtitle ? `${subtitle} · ` : ''}
          {formatHectares(areaHa(field.geometry))} ha · {formatCoords(lat, lon)} · Scenario: {RAIN_WORDS[rainStep].toLowerCase()} rain,{' '}
          {HEAT_WORDS[heatStep].toLowerCase()} heat
        </p>
      </header>

      {/* Bottom-line recommendation */}
      <section className="print-report__callout">
        <div className="print-report__callout-head">
          <div>
            <p className="print-report__kicker">{best ? closeCallLabel(analysis, current.id) : 'Recommendation'}</p>
            <h2 className="print-report__headline">{best && best.overall.value !== null ? shortName(best) : 'Could not rank rotations'}</h2>
          </div>
          {best && best.overall.value !== null && (
            <div className="print-report__score-box">
              <span className="print-report__score-num number">{whole(best.overall.value)}</span>
              <span className="print-report__score-den">/ 100</span>
            </div>
          )}
        </div>
        <ul className="print-report__bullets">
          {best && best.overall.value !== null ? (
            <>
              <li>
                <strong>Verdict:</strong> {analysis.close_call ? analysis.close_call.text : reasonSentence(best, current)}
              </li>
              <li>
                <strong>Score stability:</strong>{' '}
                {[
                  cameOutBest(best),
                  best.overall.low !== null && best.overall.high !== null && whole(best.overall.low) !== whole(best.overall.high)
                    ? `Typical range: ${whole(best.overall.low)} to ${whole(best.overall.high)} out of 100.`
                    : null,
                  conciseDoubt(analysis),
                ]
                  .filter(Boolean)
                  .join(' ')}
              </li>
              <li>
                <strong>Field cover ({shortName(best)}):</strong> {calendarLines(best)} (Bare soil:{' '}
                {best.cover_calendar.bare_weeks_per_year.value !== null
                  ? formatWhole(best.cover_calendar.bare_weeks_per_year.value, best.cover_calendar.bare_weeks_per_year.unit)
                  : 'not available'}
                ).
              </li>
            </>
          ) : (
            <li>{best?.overall.null_explanation ?? current.overall.null_explanation ?? 'Too much field data is missing to rank rotations.'}</li>
          )}
          {analysis.ranking_note && (
            <li>
              <strong>Note:</strong> {analysis.ranking_note}
            </li>
          )}
          {!scenarioIsNormal && (
            <li>
              <strong>Scenario:</strong> Stressed weather simulation ({RAIN_WORDS[rainStep].toLowerCase()} rain, {HEAT_WORDS[heatStep].toLowerCase()} heat); all
              values are modeled.
            </li>
          )}
        </ul>
      </section>

      {/* 1. Field & farm snapshot */}
      <section className="print-report__section">
        <h2 className="print-report__h2">1. Field &amp; Farm Setup</h2>
        <ul className="print-report__bullets print-report__bullets--two-col">
          <li>
            <strong>Growing now:</strong> {shortName(current)} ({baselineOrigin})
          </li>
          <li>
            <strong>Water supply:</strong> {waterOption}
          </li>
          <li>
            <strong>Your priorities:</strong>{' '}
            {rankedWeights.length > 0 ? rankedWeights.map((w) => `${w.rank}. ${PRIORITY_WORDS[w.priority]}`).join(' · ') : 'Equal weight'}
          </li>
          <li>
            <strong>Water need beyond rain:</strong> {waterNowWords}
          </li>
          <li>
            <strong>Bare soil now:</strong> {bareNowWords}
          </li>
          <li>
            <strong>Data coverage:</strong> {covered}/{analysis.datasets.length} sources ({joinList(evidenceParts)})
          </li>
        </ul>
        {measuredEt && (
          <p className="print-report__note">
            <strong>Satellite check (OpenET):</strong> {measuredEt.summary}
          </p>
        )}
      </section>

      {/* 2. Side-by-side comparison table */}
      <section className="print-report__section">
        <h2 className="print-report__h2">2. Rotation Comparison</h2>
        <table className="print-report__table">
          <thead>
            <tr>
              <th scope="col">Measure</th>
              {orderedRotations.map((rotation) => (
                <th key={rotation.id} scope="col">
                  <span className="print-report__col-title">{shortName(rotation)}</span>
                  <span className="print-report__col-sub">
                    {rotation.role === 'current' ? 'Growing now' : rotation.overall.rank === 1 ? 'Best fit' : `Rank #${rotation.overall.rank ?? '-'}`}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Overall fit score</th>
              {orderedRotations.map((rotation) => {
                const { value, low, high, rank_stability: stab } = rotation.overall;
                const wins = stab.share_ranked_first !== null ? `Best in ${Math.round(stab.share_ranked_first * stab.n_runs)}/${stab.n_runs} yrs` : null;
                const range = low !== null && high !== null && whole(low) !== whole(high) ? `${whole(low)} to ${whole(high)}` : null;
                return (
                  <td key={rotation.id}>
                    <strong className="number">{value !== null ? `${whole(value)} / 100` : 'Unscored'}</strong>
                    {(range || wins) && <span className="print-report__cell-sub">{[range ? `Range ${range}` : null, wins].filter(Boolean).join(' · ')}</span>}
                  </td>
                );
              })}
            </tr>
            <tr>
              <th scope="row">Bare soil</th>
              {orderedRotations.map((rotation) => {
                const bare = rotation.cover_calendar.bare_weeks_per_year;
                const weeks = bare.value !== null ? `${Math.round(bare.value)} ${Math.round(bare.value) === 1 ? 'week' : 'weeks'} / yr` : 'Not available';
                return (
                  <td key={rotation.id}>
                    <span className="number">{weeks}</span>
                  </td>
                );
              })}
            </tr>
            {orderedScoreIds.map((scoreId) => {
              const pRank = priorityRankByScore.get(scoreId);
              return (
                <tr key={scoreId}>
                  <th scope="row">
                    {SCORE_WORDS[scoreId]}
                    {pRank !== undefined && <span className="print-report__priority-tag">#{pRank}</span>}
                  </th>
                  {orderedRotations.map((rotation) => {
                    const score = scoreOf(rotation, scoreId);
                    const tradeoff = rotation.role === 'alternative' ? rotation.tradeoffs.find((t) => t.score_id === scoreId) : undefined;
                    const verdict = tradeoff ? verdictOf(tradeoff) : null;
                    const showBadge = verdict && (verdict.direction === 'better' || verdict.direction === 'worse' || tradeoff?.direction === 'uncertain');
                    return (
                      <td key={rotation.id}>
                        <span className="number">{formatCompactScore(score, analysis.currency)}</span>
                        {showBadge && (
                          <span className="print-report__verdict" data-direction={verdict.direction}>
                            {verdict.word}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      {/* 3. Switching options summary */}
      {alternatives.length > 0 && (
        <section className="print-report__section">
          <h2 className="print-report__h2">3. Switching Options: Gains &amp; Tradeoffs</h2>
          <div className="print-report__options-grid">
            {alternatives.map((alt) => {
              const gains = alt.tradeoffs
                .filter((t) => t.direction === 'better')
                .map((t) => `${SCORE_WORDS[t.score_id]} (${formatCompactScore(scoreOf(current, t.score_id), analysis.currency)} to ${formatCompactScore(scoreOf(alt, t.score_id), analysis.currency)})`);
              const costs = alt.tradeoffs
                .filter((t) => t.direction === 'worse')
                .map((t) => `${SCORE_WORDS[t.score_id]} (${formatCompactScore(scoreOf(current, t.score_id), analysis.currency)} to ${formatCompactScore(scoreOf(alt, t.score_id), analysis.currency)})`);
              const close = alt.tradeoffs.filter((t) => t.direction === 'uncertain').map((t) => SCORE_WORDS[t.score_id].toLowerCase());
              const failures = summarizeFailures(alt, driestOnly);
              return (
                <div key={alt.id} className="print-report__option-card">
                  <h3 className="print-report__option-title">
                    {shortName(alt)} <span className="print-report__option-sub">({CHANGE_LEVEL_WORDS[alt.change_level].replace(/\.$/, '').toLowerCase()})</span>
                  </h3>
                  <ul className="print-report__bullets">
                    <li>
                      <strong>Gains:</strong> {gains.length > 0 ? gains.join('; ') : 'No clear gain on scored measures'}
                    </li>
                    <li>
                      <strong>Costs:</strong> {costs.length > 0 ? costs.join('; ') : 'None measured in scored metrics'}
                      {close.length > 0 ? ` · Close call on ${joinList(close)}` : ''}
                    </li>
                    <li>
                      <strong>Calendar:</strong> {calendarLines(alt)}
                    </li>
                    {failures && (
                      <li>
                        <strong>Season failure odds:</strong> {failures}
                      </li>
                    )}
                  </ul>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 4 & 5. Weather risks & Agronomist checklist */}
      <div className="print-report__two-col-sections">
        <section className="print-report__section">
          <h2 className="print-report__h2">4. Weather Risks ({shortName(current)})</h2>
          {current.risk_calendar.null_reason ? (
            <p className="print-report__note">{current.risk_calendar.null_explanation}</p>
          ) : (
            <ul className="print-report__bullets">
              <li>
                <strong>Summary:</strong>{' '}
                {totalRiskyMonths === 0 || !mainRisk
                  ? 'No elevated risk months stand out.'
                  : `${totalRiskyMonths} risky ${totalRiskyMonths === 1 ? 'month' : 'months'} in all; ${RISK_SUBJECT[mainRisk.id].name.toLowerCase()} is the main risk.`}
              </li>
              {activeRisks.map((row) => {
                const parts: string[] = [];
                if (row.highMonths.length > 0) parts.push(`High in ${monthSpanWords(row.highMonths)}`);
                if (row.someMonths.length > 0) parts.push(`Some in ${monthSpanWords(row.someMonths)}`);
                return (
                  <li key={row.id}>
                    <strong>{row.label}:</strong> {parts.join('; ')}.
                  </li>
                );
              })}
              {quietRisks.length > 0 && (
                <li>
                  <strong>Low risk all year:</strong> {quietRisks.map((r) => r.label).join(', ')}.
                </li>
              )}
              {summarizeFailures(current, driestOnly) && (
                <li>
                  <strong>Season failure odds:</strong> {summarizeFailures(current, driestOnly)}
                </li>
              )}
            </ul>
          )}
        </section>

        <section className="print-report__section">
          <h2 className="print-report__h2">5. Agronomist Checklist &amp; Limits</h2>
          <ul className="print-report__bullets">
            {reviews.map((review) => (
              <li key={review.topic}>
                <strong>{review.topic}:</strong> {review.text} <em>({REVIEWER_WORDS[review.reviewer]})</em>
              </li>
            ))}
            {gaps.map((gap) => (
              <li key={gap.id}>{gap.text}</li>
            ))}
          </ul>
        </section>
      </div>

      <footer className="print-report__footer">
        <p>{REMINDER}</p>
        <p className="print-report__footer-meta">Leyar Shift · NASA Space Apps Challenge 2026</p>
      </footer>
    </article>
  );
}
