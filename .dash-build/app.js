const LOW_SCORE = 60, GOOD_SCORE = 80, LOW_WAKE = 50, HIGH_WAKE = 90;
const hcParse = (s) => new Date(s + 'T00:00:00Z');
const hcDay = d3.utcFormat('%a %-d %b');
const hcTick = d3.utcFormat('%-d %b');
const hcHm = (m) => Math.floor(m / 60) + 'h ' + String(Math.round(m) % 60).padStart(2, '0') + 'm';

dash.loader('sleep', {
  description: 'Takes the list of nights out of the answer and keeps the columns this page uses.',
  fn: ({answer}) => {
    const nights = answer && answer.nights;
    if (!Array.isArray(nights)) throw new Error(typeof answer === 'string' ? answer.slice(0, 300) : 'The answer held no list of nights');
    const v = (x) => (x === undefined ? null : x);
    return nights.map((n) => ({date: v(n.date), night_of: v(n.night_of), bedtime: v(n.bedtime), wake_time: v(n.wake_time), asleep_min: v(n.asleep_min), deep_min: v(n.deep_min), light_min: v(n.light_min), rem_min: v(n.rem_min), awake_min: v(n.awake_min), score: v(n.score), resting_hr: v(n.resting_hr)}));
  },
});

dash.loader('days', {
  description: 'Reads the 10 most recent daily summaries, then asks for the two 10-day windows before them, and keeps the Body Battery, resting heart rate, steps, stress and intensity minutes columns. The weekly intensity goal is turned from seconds into minutes.',
  fn: async ({answer, call}) => {
    const pick = (a) => (Array.isArray(a) ? a : a && (a.records || a.items)) || null;
    const first = pick(answer);
    if (!first) throw new Error(typeof answer === 'string' ? answer.slice(0, 300) : 'The answer held no daily summaries');
    let all = first.slice();
    for (let i = 0; i < 2; i++) {
      const oldest = all.map((r) => r.calendarDate).filter(Boolean).sort()[0];
      if (!oldest) break;
      const end = new Date(oldest + 'T00:00:00Z');
      end.setUTCDate(end.getUTCDate() - 1);
      const start = new Date(end);
      start.setUTCDate(start.getUTCDate() - 9);
      const iso = (d) => d.toISOString().slice(0, 10);
      const more = pick(await call('garmin_get_daily_summaries', {start_date: iso(start), end_date: iso(end), limit: 10}));
      if (!more || !more.length) break;
      all = all.concat(more);
    }
    const v = (x) => (x === undefined ? null : x);
    const seen = new Set();
    return all
      .filter((r) => r.calendarDate && !seen.has(r.calendarDate) && seen.add(r.calendarDate))
      .map((r) => ({date: r.calendarDate, wake: v(r.bodyBatteryAtWakeTime), high: v(r.bodyBatteryHighestValue), low: v(r.bodyBatteryLowestValue), latest: v(r.bodyBatteryLatestValue), charged: v(r.bodyBatteryChargedValue), drained: v(r.bodyBatteryDrainedValue), rhr: v(r.restingHeartRateInBeatsPerMinute), steps: v(r.steps), stress: v(r.averageStressLevel), qualifier: v(r.stressQualifier), intensity_min: v(r.intensity_minutes), intensity_goal: r.intensityDurationGoalInSeconds == null ? null : Math.round(r.intensityDurationGoalInSeconds / 60), partial: !!r.is_partial_day}))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  },
});

dash.loader('activities', {
  description: 'Takes the list of activities out of the answer and keeps the columns this page uses.',
  fn: ({answer}) => {
    const list = Array.isArray(answer) ? answer : answer && (answer.activities || answer.items);
    if (!Array.isArray(list)) throw new Error(typeof answer === 'string' ? answer.slice(0, 300) : 'The answer held no list of activities');
    const v = (x) => (x === undefined ? null : x);
    return list.map((a) => ({id: String(a.activityId), date: v(a.local_date), name: v(a.activityName), type: v(a.activityType), seconds: v(a.durationInSeconds), meters: v(a.distanceInMeters), avg_hr: v(a.averageHeartRateInBeatsPerMinute), max_hr: v(a.maxHeartRateInBeatsPerMinute), kcal: v(a.activeKilocalories)}));
  },
});

dash.calc('sleep7', {
  title: 'Sleep, last 7 nights',
  description: 'Average sleep score and hours asleep over the 7 most recent nights, and how many of them scored 80 or better.',
  inputs: ['sleep'],
  fn: (sleep) => {
    const n = sleep.filter((r) => r.score != null && r.asleep_min != null).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 7);
    if (!n.length) return [];
    const avg = (k) => n.reduce((s, r) => s + Number(r[k]), 0) / n.length;
    return [{nights: n.length, avg_score: Math.round(avg('score')), avg_hours: Math.round(avg('asleep_min') / 6) / 10, good_nights: n.filter((r) => r.score >= 80).length}];
  },
});

dash.calc('battery7', {
  title: 'Body Battery, last 7 days',
  description: 'Average Body Battery on waking and average daily low over the 7 most recent finished days, and the change in the waking average from the 7 days before.',
  inputs: ['days'],
  fn: (days) => {
    const d = days.filter((r) => !r.partial && r.wake != null).sort((a, b) => (a.date < b.date ? 1 : -1));
    const now = d.slice(0, 7), prev = d.slice(7, 14);
    if (!now.length) return [];
    const mean = (rows, k) => { const x = rows.filter((r) => r[k] != null); return x.length ? x.reduce((s, r) => s + Number(r[k]), 0) / x.length : null; };
    const a = mean(now, 'wake'), b = mean(prev, 'wake'), low = mean(now, 'low');
    return [{days: now.length, avg_wake: Math.round(a), prev_avg_wake: b == null ? null : Math.round(b), delta_wake: b == null ? null : Math.round(a) - Math.round(b), avg_low: low == null ? null : Math.round(low)}];
  },
});

dash.calc('work7', {
  title: 'Workouts, last 7 days',
  description: 'Number of recorded workouts and their total minutes in the 7 days up to the latest day with data, and the change in the count from the 7 days before.',
  inputs: ['activities', 'days'],
  fn: (activities, days) => {
    const ref = activities.map((a) => a.date).concat(days.map((d) => d.date)).filter(Boolean).sort().pop();
    if (!ref) return [];
    const ago = (s) => Math.round((new Date(ref + 'T00:00:00Z') - new Date(s + 'T00:00:00Z')) / 86400000);
    const now = activities.filter((a) => a.date && ago(a.date) < 7), prev = activities.filter((a) => a.date && ago(a.date) >= 7 && ago(a.date) < 14);
    return [{sessions: now.length, minutes: Math.round(now.reduce((s, a) => s + Number(a.seconds || 0), 0) / 60), prev_sessions: prev.length, delta_sessions: now.length - prev.length}];
  },
});

dash.calc('workouts', {
  title: 'All workouts',
  description: 'Each recorded activity with its length in whole minutes and a plain name for its type.',
  inputs: ['activities'],
  fn: (activities) => activities
    .map((a) => ({id: a.id, date: a.date, type: String(a.type || a.name || 'Workout').toLowerCase().replace(/_/g, ' ').replace(/^indoor cardio$/, 'cardio').replace(/ training$/, '').replace(/^./, (c) => c.toUpperCase()), minutes: a.seconds == null ? null : Math.round(a.seconds / 60), avg_hr: a.avg_hr, max_hr: a.max_hr, kcal: a.kcal}))
    .sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0)),
});

dash.calc('efforts', {
  title: 'Runs and rides, the good and the bad',
  description: 'Each run or ride against the average of your other sessions of that sport in the window. Good: 2% or more quicker, the longest, or heart rate 5+ bpm lower. Bad: 2% or more slower, or heart rate 5+ bpm higher.',
  inputs: ['activities'],
  fn: (activities) => {
    const sport = (t) => (/RUN/i.test(t || '') ? 'Run' : /CYCL|BIK|RIDE/i.test(t || '') ? 'Ride' : null);
    const rows = activities.map((a) => ({...a, sport: sport(a.type)})).filter((a) => a.sport);
    const mean = (x) => (x.length ? x.reduce((s, n) => s + n, 0) / x.length : null);
    const paceText = (a) => {
      if (!a.meters || !a.seconds) return '';
      if (a.sport === 'Ride') return (a.meters / a.seconds * 3.6).toFixed(1) + ' km/h';
      const s = a.seconds / (a.meters / 1000);
      return Math.floor(s / 60) + ':' + String(Math.round(s % 60) % 60).padStart(2, '0') + ' /km';
    };
    return rows.map((a) => {
      const others = rows.filter((o) => o.sport === a.sport && o.id !== a.id);
      const good = [], bad = [];
      if (!others.length) good.push('Only one in this window, so nothing to compare it with yet');
      else {
        const sp = a.meters && a.seconds ? a.meters / a.seconds : null;
        const osp = mean(others.filter((o) => o.meters && o.seconds).map((o) => o.meters / o.seconds));
        if (sp && osp) { if (sp >= osp * 1.02) good.push('Quicker than your average'); else if (sp <= osp * 0.98) bad.push('Slower than your average'); }
        if (a.meters && others.every((o) => a.meters > (o.meters || 0))) good.push('Your longest in this window');
        const ohr = mean(others.filter((o) => o.avg_hr != null).map((o) => Number(o.avg_hr)));
        if (a.avg_hr != null && ohr != null) { if (a.avg_hr <= ohr - 5) good.push('Heart rate lower than usual (' + a.avg_hr + ' vs ' + Math.round(ohr) + ')'); else if (a.avg_hr >= ohr + 5) bad.push('Heart rate higher than usual (' + a.avg_hr + ' vs ' + Math.round(ohr) + ')'); }
      }
      return {id: a.id, date: a.date, sport: a.sport, km: a.meters ? Math.round(a.meters / 100) / 10 : null, pace: paceText(a), avg_hr: a.avg_hr, good: good.join('. '), bad: bad.join('. ')};
    }).sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));
  },
});

dash.calc('flags', {
  title: 'The good and the bad',
  description: 'Plain rules over sleep, Body Battery and workouts. Good: nights scored 80 or better, mornings at 90+ Body Battery, 3 or more workouts in 7 days, resting heart rate steady or down. Watch: nights scored under 60, mornings under 50, days drained to 10 or less, resting heart rate up 3+ bpm on the week before, no workouts in 7 days.',
  inputs: ['sleep', 'days', 'activities'],
  fn: (sleep, days, activities) => {
    const fmt = d3.utcFormat('%a %-d %b');
    const label = (s, off) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + (off || 0)); return fmt(d); };
    const newest = (a, b) => (a.date < b.date ? 1 : -1);
    const out = [];
    const add = (kind, area, text) => out.push({kind, area, text});
    const nights = sleep.filter((r) => r.score != null);
    if (nights.length) {
      const good = nights.filter((r) => r.score >= 80), poor = nights.filter((r) => r.score < 60).sort(newest);
      if (good.length) add('good', 'Sleep', good.length + ' of ' + nights.length + ' nights scored 80 or better.');
      if (poor.length) add('bad', 'Sleep', poor.length + (poor.length === 1 ? ' poor night: ' : ' poor nights: ') + poor.slice(0, 4).map((r) => label(r.date, -1) + ' night (' + r.score + ')').join(', ') + '.');
      else add('good', 'Sleep', 'No nights scored under 60.');
    }
    const full = days.filter((r) => !r.partial && r.wake != null).sort(newest);
    if (full.length) {
      const hi = full.filter((r) => r.wake >= 90), lo = full.filter((r) => r.wake < 50), flat = full.filter((r) => r.low != null && r.low <= 10);
      if (hi.length) add('good', 'Body Battery', 'Woke at 90 or higher on ' + hi.length + ' of ' + full.length + ' days.');
      if (lo.length) add('bad', 'Body Battery', 'Started ' + lo.length + (lo.length === 1 ? ' day' : ' days') + ' under 50: ' + lo.slice(0, 4).map((r) => label(r.date) + ' (' + r.wake + ')').join(', ') + '.');
      if (flat.length) add('bad', 'Body Battery', 'Ran down to 10 or less on ' + flat.slice(0, 4).map((r) => label(r.date) + ' (' + r.low + ')').join(', ') + '.');
      const mean = (rows) => { const x = rows.filter((r) => r.rhr != null); return x.length ? x.reduce((s, r) => s + Number(r.rhr), 0) / x.length : null; };
      const a = mean(full.slice(0, 7)), b = mean(full.slice(7, 14));
      if (a != null && b != null) {
        const diff = Math.round(a) - Math.round(b);
        if (diff >= 3) add('bad', 'Resting heart rate', 'Up ' + diff + ' bpm on the week before (' + Math.round(a) + ' vs ' + Math.round(b) + ').');
        else if (diff <= -3) add('good', 'Resting heart rate', 'Down ' + -diff + ' bpm on the week before (' + Math.round(a) + ' vs ' + Math.round(b) + ').');
        else add('good', 'Resting heart rate', 'Steady at about ' + Math.round(a) + ' bpm.');
      }
    }
    const ref = activities.map((x) => x.date).concat(days.map((x) => x.date)).filter(Boolean).sort().pop();
    if (ref) {
      const n = activities.filter((x) => x.date && (new Date(ref + 'T00:00:00Z') - new Date(x.date + 'T00:00:00Z')) / 86400000 < 7).length;
      if (n >= 3) add('good', 'Workouts', n + ' workouts in the last 7 days.');
      else if (n === 0) add('bad', 'Workouts', 'No workouts recorded in the last 7 days.');
    }
    return out;
  },
});

dash.calc('today', {
  title: 'Today',
  description: 'A rule of thumb from the latest morning with a Body Battery reading. Take it easy: Body Battery on waking under 50, or last night\'s sleep score under 60. Train hard: Body Battery 80 or more, sleep score 75 or more, and under 120 intensity minutes over the two days before. Otherwise go steady.',
  inputs: ['sleep', 'days'],
  fn: (sleep, days) => {
    const d = days.filter((r) => r.wake != null).sort((a, b) => (a.date < b.date ? 1 : -1));
    if (!d.length) return [];
    const t = d[0];
    const night = sleep.find((r) => r.date === t.date);
    const score = night && night.score != null ? night.score : null;
    const back = (n) => { const x = new Date(t.date + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - n); return x.toISOString().slice(0, 10); };
    const recent = days.filter((r) => r.date === back(1) || r.date === back(2)).reduce((s, r) => s + Number(r.intensity_min || 0), 0);
    const verdict = t.wake < 50 || (score != null && score < 60) ? 'easy' : t.wake >= 80 && score != null && score >= 75 && recent < 120 ? 'hard' : 'steady';
    return [{date: t.date, verdict, sleep_score: score, wake: t.wake, recent_minutes: recent}];
  },
});

dash.calc('weeks', {
  title: 'Intensity minutes by week',
  description: 'Garmin\'s daily intensity minutes (moderate plus twice vigorous) added up for each week starting on Monday, with the number of days each week holds and your weekly goal from Garmin.',
  inputs: ['days'],
  fn: (days) => {
    const goalRow = days.filter((r) => r.intensity_goal != null).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    const goal = goalRow ? goalRow.intensity_goal : null;
    const by = new Map();
    days.forEach((r) => {
      const x = new Date(r.date + 'T00:00:00Z');
      x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
      const k = x.toISOString().slice(0, 10);
      const w = by.get(k) || {date: k, minutes: 0, days: 0, full_days: 0};
      w.minutes += Number(r.intensity_min || 0);
      w.days += 1;
      if (!r.partial) w.full_days += 1;
      by.set(k, w);
    });
    return [...by.values()].sort((a, b) => (a.date < b.date ? 1 : -1)).map((w) => ({date: w.date, minutes: w.minutes, days: w.days, complete: w.full_days === 7, goal, met: goal != null && w.minutes >= goal}));
  },
});

function hcValue(name, src, field, fmt, cls) {
  dash.draw(name, (el) => {
    const d = dash.data(src);
    el.classList.toggle('dash-skeleton', d.status === 'loading');
    const row = d.status === 'ok' && d.data && d.data[0];
    const v = row ? row[field] : null;
    el.textContent = v == null ? '—' : fmt ? fmt(v) : String(v);
    if (cls) { el.classList.toggle('hc-up', v != null && v > 0); el.classList.toggle('hc-down', v != null && v < 0); }
  });
}
const hcSigned = (v) => (v > 0 ? '+' + v : String(v));
hcValue('today-date', 'today', 'date', (v) => hcDay(hcParse(v)));
hcValue('today-sleep', 'today', 'sleep_score');
hcValue('today-wake', 'today', 'wake');
hcValue('today-recent', 'today', 'recent_minutes');
hcValue('intensity-goal', 'weeks', 'goal');
hcValue('lede-sleep', 'sleep7', 'avg_score');
hcValue('lede-battery', 'battery7', 'avg_wake');
hcValue('lede-work', 'work7', 'sessions');
hcValue('tile-sleep-score', 'sleep7', 'avg_score');
hcValue('tile-sleep-hours', 'sleep7', 'avg_hours', (v) => v.toFixed(1));
hcValue('tile-sleep-good', 'sleep7', 'good_nights');
hcValue('tile-battery-wake', 'battery7', 'avg_wake');
hcValue('tile-battery-delta', 'battery7', 'delta_wake', hcSigned, true);
hcValue('tile-battery-low', 'battery7', 'avg_low');
hcValue('tile-work-sessions', 'work7', 'sessions');
hcValue('tile-work-minutes', 'work7', 'minutes');
hcValue('tile-work-delta', 'work7', 'delta_sessions', hcSigned, true);

function hcNote(el, text) {
  const p = document.createElement('p');
  p.className = 'hc-note';
  p.textContent = text;
  el.replaceChildren(p);
}
function hcGate(el, d, has) {
  if (d.status === 'loading') return false;
  el.classList.remove('dash-skeleton');
  if (d.status === 'error') { hcNote(el, 'This part failed to load.'); return false; }
  if (d.status !== 'ok') { hcNote(el, '—'); return false; }
  if (!has) { hcNote(el, 'Nothing recorded in this window yet.'); return false; }
  return true;
}
function hcTip(el) {
  const t = document.createElement('div');
  t.className = 'hc-tip';
  t.hidden = true;
  el.appendChild(t);
  const show = (lines, ev) => {
    t.replaceChildren(...lines.map((l, i) => { const d = document.createElement('div'); d.textContent = l; if (i === 0) d.className = 'hc-tip-h'; return d; }));
    t.hidden = false;
    const b = el.getBoundingClientRect();
    let x = ev.clientX - b.left + 12, y = ev.clientY - b.top + 12;
    if (x + t.offsetWidth > b.width) x = Math.max(0, ev.clientX - b.left - t.offsetWidth - 12);
    if (y + t.offsetHeight > b.height) y = Math.max(0, b.height - t.offsetHeight);
    t.style.left = x + 'px';
    t.style.top = y + 'px';
  };
  return {show, hide: () => { t.hidden = true; }};
}
function hcFrame(el, rows, yMax, yTicks, yFmt, label, opt) {
  const yMin = (opt && opt.yMin) || 0;
  const W = Math.max(240, el.clientWidth || 600), H = (opt && opt.H) || 230, m = {t: 20, r: 16, b: 24, l: 34};
  const svg = d3.create('svg').attr('width', W).attr('height', H).attr('role', 'img').attr('aria-label', label);
  const x = d3.scaleBand().domain(rows.map((r) => r.date)).range([m.l, W - m.r]).padding(0.25);
  const y = d3.scaleLinear().domain([yMin, yMax]).range([H - m.b, m.t]);
  svg.append('g').selectAll('line').data(yTicks).join('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', (d) => y(d)).attr('y2', (d) => y(d)).style('stroke', 'var(--cds-chart-grid)');
  svg.append('g').selectAll('text').data(yTicks).join('text').attr('class', 'hc-tick').attr('x', m.l - 6).attr('y', (d) => y(d)).attr('dy', '0.32em').attr('text-anchor', 'end').text(yFmt);
  const step = Math.max(1, Math.ceil(rows.length * 48 / (W - m.l - m.r)));
  svg.append('g').selectAll('text').data(rows.filter((r, i) => (rows.length - 1 - i) % step === 0)).join('text').attr('class', 'hc-tick').attr('x', (r) => x(r.date) + x.bandwidth() / 2).attr('y', H - 6).attr('text-anchor', 'middle').text((r) => hcTick(hcParse(r.date)));
  return {svg, x, y, H, m};
}
function hcHover(sel, tip, lines) {
  sel.on('pointerenter pointermove', (ev, r) => tip.show(lines(r), ev)).on('pointerleave', () => tip.hide());
}

dash.draw('sleep-chart', (el) => {
  const s = dash.data('sleep');
  const rows = s.status === 'ok' ? s.data.filter((r) => r.date && r.asleep_min != null).slice().sort((a, b) => d3.ascending(a.date, b.date)) : [];
  if (!hcGate(el, s, rows.length > 0)) return;
  const yMax = Math.max(10, Math.ceil(d3.max(rows, (r) => r.asleep_min / 60)));
  const f = hcFrame(el, rows, yMax, d3.range(0, yMax + 1, 2), (d) => d + 'h', 'Hours asleep each night, with the sleep score above each bar');
  const bars = f.svg.append('g').selectAll('rect').data(rows).join('rect')
    .attr('x', (r) => f.x(r.date)).attr('width', f.x.bandwidth())
    .attr('y', (r) => f.y(r.asleep_min / 60)).attr('height', (r) => Math.max(1, f.y(0) - f.y(r.asleep_min / 60))).attr('rx', 2)
    .style('fill', (r) => (r.score != null && r.score < LOW_SCORE ? 'var(--cds-chart-status-critical)' : dash.colors[0]));
  if (f.x.bandwidth() >= 16) f.svg.append('g').selectAll('text').data(rows.filter((r) => r.score != null)).join('text').attr('class', 'hc-val').attr('text-anchor', 'middle').attr('x', (r) => f.x(r.date) + f.x.bandwidth() / 2).attr('y', (r) => f.y(r.asleep_min / 60) - 5).text((r) => r.score);
  el.replaceChildren(f.svg.node());
  const tip = hcTip(el);
  hcHover(bars, tip, (r) => [
    'Woke ' + hcDay(hcParse(r.date)),
    'Asleep ' + hcHm(r.asleep_min) + (r.bedtime && r.wake_time ? ' (' + r.bedtime + ' to ' + r.wake_time + ')' : ''),
    'Sleep score ' + (r.score == null ? 'not given' : r.score),
    'Deep ' + (r.deep_min == null ? '?' : hcHm(r.deep_min)) + ', REM ' + (r.rem_min == null ? '?' : hcHm(r.rem_min)) + ', awake ' + (r.awake_min == null ? '?' : hcHm(r.awake_min)),
  ]);
});

dash.draw('battery-chart', (el) => {
  const s = dash.data('days');
  const rows = s.status === 'ok' ? s.data.map((r) => ({...r, top: r.wake != null ? r.wake : r.high, bottom: r.low != null ? r.low : r.latest})).filter((r) => r.date && r.top != null && r.bottom != null).sort((a, b) => d3.ascending(a.date, b.date)) : [];
  if (!hcGate(el, s, rows.length > 0)) return;
  const f = hcFrame(el, rows, 100, [0, 25, 50, 75, 100], (d) => d, 'Body Battery each day, from the lowest level up to the level on waking');
  const g = f.svg.append('g').selectAll('g').data(rows).join('g').style('opacity', (r) => (r.partial ? 0.55 : 1));
  g.append('rect').attr('x', (r) => f.x(r.date)).attr('width', f.x.bandwidth()).attr('y', (r) => f.y(Math.max(r.top, r.bottom))).attr('height', (r) => Math.max(2, Math.abs(f.y(r.bottom) - f.y(r.top)))).attr('rx', 2).style('fill', dash.colors[0]).style('fill-opacity', 0.35);
  g.append('circle').attr('cx', (r) => f.x(r.date) + f.x.bandwidth() / 2).attr('cy', (r) => f.y(r.top)).attr('r', Math.max(2.5, Math.min(5, f.x.bandwidth() / 2))).style('fill', (r) => (r.top < LOW_WAKE ? 'var(--cds-chart-status-critical)' : dash.colors[0]));
  const hit = g.append('rect').attr('x', (r) => f.x(r.date)).attr('width', f.x.bandwidth()).attr('y', f.m.t).attr('height', f.H - f.m.t - f.m.b).style('fill', 'transparent');
  el.replaceChildren(f.svg.node());
  const tip = hcTip(el);
  hcHover(hit, tip, (r) => [
    hcDay(hcParse(r.date)) + (r.partial ? ' (day in progress)' : ''),
    'Woke at ' + (r.wake == null ? '?' : r.wake),
    (r.partial ? 'Latest ' : 'Lowest ') + r.bottom,
    'Charged ' + (r.charged == null ? '?' : '+' + r.charged) + ', drained ' + (r.drained == null ? '?' : '-' + r.drained),
    'Resting heart rate ' + (r.rhr == null ? '?' : r.rhr + ' bpm'),
  ]);
});

function hcLine(name, field, cfg) {
  dash.draw(name, (el) => {
    const s = dash.data('days');
    const rows = s.status === 'ok' ? s.data.filter((r) => r.date && r[field] != null).slice().sort((a, b) => d3.ascending(a.date, b.date)) : [];
    if (!hcGate(el, s, rows.length > 0)) return;
    const [lo, hi] = cfg.domain(rows.map((r) => Number(r[field])));
    const f = hcFrame(el, rows, hi, d3.ticks(lo, hi, 4), (d) => d, cfg.label, {yMin: lo, H: 170});
    const cx = (r) => f.x(r.date) + f.x.bandwidth() / 2, cy = (r) => f.y(Number(r[field]));
    f.svg.append('path').attr('d', d3.line().x(cx).y(cy)(rows)).style('fill', 'none').style('stroke', dash.colors[0]).style('stroke-width', 1.5);
    f.svg.append('g').selectAll('circle').data(rows).join('circle').attr('cx', cx).attr('cy', cy).attr('r', (r) => (cfg.flag(r) ? 4 : 2.5)).style('fill', (r) => (cfg.flag(r) ? 'var(--cds-chart-status-critical)' : dash.colors[0])).style('opacity', (r) => (r.partial ? 0.5 : 1));
    const last = rows[rows.length - 1];
    f.svg.append('text').attr('class', 'hc-val').attr('text-anchor', 'end').attr('x', cx(last) + 6).attr('y', cy(last) - 8).text(last[field]);
    const hit = f.svg.append('g').selectAll('rect').data(rows).join('rect').attr('x', (r) => f.x(r.date)).attr('width', f.x.bandwidth()).attr('y', f.m.t).attr('height', f.H - f.m.t - f.m.b).style('fill', 'transparent');
    el.replaceChildren(f.svg.node());
    hcHover(hit, hcTip(el), (r) => [hcDay(hcParse(r.date)) + (r.partial ? ' (day in progress)' : '')].concat(cfg.lines(r)));
  });
}
hcLine('stress-chart', 'stress', {
  label: 'Average stress level each day',
  domain: (v) => [0, Math.max(50, Math.ceil(d3.max(v) / 10) * 10)],
  flag: (r) => /stressful/.test(r.qualifier || ''),
  lines: (r) => ['Average stress ' + r.stress, 'Garmin rated the day: ' + String(r.qualifier || 'not rated').replace(/_/g, ' ')],
});
hcLine('rhr-chart', 'rhr', {
  label: 'Resting heart rate each day in beats per minute',
  domain: (v) => [Math.floor((d3.min(v) - 2) / 5) * 5, Math.ceil((d3.max(v) + 2) / 5) * 5],
  flag: () => false,
  lines: (r) => ['Resting heart rate ' + r.rhr + ' bpm'],
});

dash.draw('intensity-chart', (el) => {
  const s = dash.data('weeks');
  const rows = s.status === 'ok' && Array.isArray(s.data) ? s.data.slice().sort((a, b) => d3.ascending(a.date, b.date)) : [];
  if (!hcGate(el, s, rows.length > 0)) return;
  const goal = rows[0].goal;
  const top = Math.max(d3.max(rows, (r) => r.minutes), goal || 0) * 1.15 || 10;
  const f = hcFrame(el, rows, top, d3.ticks(0, top, 4), (d) => d, 'Intensity minutes for each week against the weekly goal');
  const bars = f.svg.append('g').selectAll('rect').data(rows).join('rect').attr('x', (r) => f.x(r.date)).attr('width', f.x.bandwidth()).attr('y', (r) => f.y(r.minutes)).attr('height', (r) => Math.max(1, f.y(0) - f.y(r.minutes))).attr('rx', 2).style('fill', dash.colors[0]).style('fill-opacity', (r) => (r.complete ? 1 : 0.4));
  f.svg.append('g').selectAll('text').data(rows).join('text').attr('class', 'hc-val').attr('text-anchor', 'middle').attr('x', (r) => f.x(r.date) + f.x.bandwidth() / 2).attr('y', (r) => f.y(r.minutes) - 5).text((r) => r.minutes);
  if (goal != null) f.svg.append('line').attr('x1', f.m.l).attr('x2', f.x.range()[1]).attr('y1', f.y(goal)).attr('y2', f.y(goal)).style('stroke', 'var(--cds-chart-reference)').style('stroke-dasharray', '4 3');
  el.replaceChildren(f.svg.node());
  hcHover(bars, hcTip(el), (r) => ['Week from ' + hcDay(hcParse(r.date)), r.minutes + ' intensity minutes', goal == null ? 'No goal set' : (r.met ? 'Goal of ' + goal + ' met' : (goal - r.minutes) + ' short of the goal of ' + goal), r.complete ? 'All 7 days' : r.days + ' of 7 days so far or on record']);
});

function hcList(name, kind) {
  dash.draw(name, (ul) => {
    const d = dash.data('flags');
    const rows = d.status === 'ok' && Array.isArray(d.data) ? d.data.filter((r) => r.kind === kind) : [];
    const li = (area, text) => { const e = document.createElement('li'); if (area) { const a = document.createElement('span'); a.className = 'hc-area'; a.textContent = area; e.appendChild(a); } e.appendChild(document.createTextNode(text)); return e; };
    if (d.status === 'loading') { ul.replaceChildren(); return; }
    if (d.status === 'error') { ul.replaceChildren(li('', 'This part failed to load.')); return; }
    if (d.status !== 'ok') { ul.replaceChildren(li('', '—')); return; }
    ul.replaceChildren(...(rows.length ? rows.map((r) => li(r.area, r.text)) : [li('', kind === 'good' ? 'Nothing stands out yet.' : 'Nothing to flag.')]));
  });
}
hcList('flags-good', 'good');
hcList('flags-bad', 'bad');

function hcRows(name, src, cols) {
  dash.draw(name, (tb) => {
    const d = dash.data(src);
    const one = (text) => { const tr = document.createElement('tr'), td = document.createElement('td'); td.colSpan = cols.length; td.textContent = text; tr.appendChild(td); return tr; };
    if (d.status === 'loading') { tb.replaceChildren(); return; }
    if (d.status === 'error') { tb.replaceChildren(one('This part failed to load.')); return; }
    if (d.status !== 'ok') { tb.replaceChildren(one('—')); return; }
    const rows = Array.isArray(d.data) ? d.data : [];
    if (!rows.length) { tb.replaceChildren(one('Nothing recorded in this window yet.')); return; }
    tb.replaceChildren(...rows.map((r) => {
      const tr = document.createElement('tr');
      tr.dataset.key = encodeURIComponent(r.id);
      cols.forEach((c) => { const td = document.createElement('td'); if (c.cls) td.className = c.cls; const v = r[c.field]; td.textContent = v == null || v === '' ? '' : c.fmt ? c.fmt(v) : String(v); tr.appendChild(td); });
      return tr;
    }));
  });
}
const hcDate = (v) => hcDay(hcParse(v));
hcRows('work-rows', 'workouts', [{field: 'date', fmt: hcDate}, {field: 'type'}, {field: 'minutes', cls: 'hc-num'}, {field: 'avg_hr', cls: 'hc-num'}, {field: 'max_hr', cls: 'hc-num'}, {field: 'kcal', cls: 'hc-num'}]);
hcRows('effort-rows', 'efforts', [{field: 'date', fmt: hcDate}, {field: 'sport'}, {field: 'km', cls: 'hc-num'}, {field: 'pace'}, {field: 'avg_hr', cls: 'hc-num'}, {field: 'good', cls: 'hc-wrap'}, {field: 'bad', cls: 'hc-wrap'}]);

dash.onData(() => {
  const t = dash.data('today');
  const verdict = t.status === 'ok' && Array.isArray(t.data) && t.data[0] ? t.data[0].verdict : null;
  ['hard', 'steady', 'easy'].forEach((k) => document.querySelectorAll('.hc-v-' + k).forEach((n) => { n.hidden = verdict !== k; }));
  const e = dash.data('efforts');
  const has = e.status === 'ok' && Array.isArray(e.data) && e.data.length > 0;
  document.querySelectorAll('.hc-efforts-table').forEach((n) => { n.hidden = !has; });
  document.querySelectorAll('.hc-efforts-empty').forEach((n) => { n.hidden = has || e.status !== 'ok'; });
});
