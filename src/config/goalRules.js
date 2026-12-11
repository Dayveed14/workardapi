// ============================================================
// GOALS & KPIs: the rules
//   - How a result against target becomes a 1–5 score
//   - Suggested KPIs for each kind of department (HR picks from these, or writes their own)
// ============================================================

// Results share of a review's score (the rest is behaviours). Each company can change it
// in Settings → Reviews.
export const DEFAULT_KPI_WEIGHT = 70;

// % of target achieved → score out of 5
//   under 50% → 1 · 50–74% → 2 · 75–89% → 3 · 90–109% → 4 · 110% and over → 5
export const SCORE_BANDS = [
  { from: 110, score: 5, label: 'Beat the target' },
  { from: 90, score: 4, label: 'Met the target' },
  { from: 75, score: 3, label: 'Nearly there' },
  { from: 50, score: 2, label: 'Below target' },
  { from: 0, score: 1, label: 'Well below target' },
];

export function scoreFor(achievement) {
  if (achievement === null || achievement === undefined) return null;
  return SCORE_BANDS.find((b) => achievement >= b.from).score;
}

// % of target achieved. "up" KPIs: more is better (sales). "down" KPIs: less is better
// (complaints, days to resolve), so beating a target of 10 with 5 is 200%.
// Kept between 0 and 200 so one huge result can't hide everything else.
export function achievementFor({ direction, target, actual }) {
  if (actual === null || actual === undefined || actual === '') return null;
  const t = Number(target);
  const a = Number(actual);
  let pct;
  if (direction === 'down') pct = a <= 0 ? 200 : (t / a) * 100;
  else pct = t <= 0 ? (a > 0 ? 200 : 100) : (a / t) * 100;
  return Math.round(Math.min(200, Math.max(0, pct)) * 100) / 100;
}

// ---------- Suggested KPIs by department ----------
// Matched on the department's name (e.g. "Sales & Marketing" gets both lists).
// unit: shown beside numbers · direction: up = higher is better · kind: total = the yearly
// target is shared across the periods; rate = the same target every period (e.g. 95%).
const KPI = (name, unit, direction, kind, description) => ({ name, unit, direction, kind, description });

export const KPI_LIBRARY = [
  {
    match: /sales|business dev|commercial/i,
    kpis: [
      KPI('Revenue closed', '₦', 'up', 'total', 'Value of sales closed (invoiced)'),
      KPI('New customers won', 'customers', 'up', 'total', 'Customers who bought for the first time'),
      KPI('Sales calls / visits', 'calls', 'up', 'total', 'Calls and visits logged in Customers'),
      KPI('Lead-to-customer rate', '%', 'up', 'rate', 'Leads that became customers'),
      KPI('Money collected', '₦', 'up', 'total', 'Invoices paid by your customers'),
    ],
  },
  {
    match: /marketing|brand|communication|media/i,
    kpis: [
      KPI('Leads generated', 'leads', 'up', 'total', 'New leads from campaigns'),
      KPI('Campaigns delivered on time', '%', 'up', 'rate', 'Campaigns launched by their planned date'),
      KPI('Cost per lead', '₦', 'down', 'rate', 'Marketing spend ÷ leads'),
      KPI('Social media followers gained', 'followers', 'up', 'total'),
    ],
  },
  {
    match: /customer|support|service|help ?desk|care/i,
    kpis: [
      KPI('Complaints resolved', 'complaints', 'up', 'total'),
      KPI('Average days to resolve', 'days', 'down', 'rate', 'From complaint to resolved'),
      KPI('Customer satisfaction', '%', 'up', 'rate', 'From customer feedback'),
      KPI('Calls answered', '%', 'up', 'rate'),
    ],
  },
  {
    match: /financ|account|audit|treasury/i,
    kpis: [
      KPI('Month-end closed on time', '%', 'up', 'rate', 'Books closed by the agreed day'),
      KPI('Days to collect payment', 'days', 'down', 'rate', 'Average days from invoice to paid'),
      KPI('Payments made on time', '%', 'up', 'rate', 'Suppliers and staff paid by the due date'),
      KPI('Spend within budget', '%', 'up', 'rate'),
    ],
  },
  {
    match: /\bhr\b|human|people|admin|talent|recruit/i,
    kpis: [
      KPI('Days to fill a vacancy', 'days', 'down', 'rate'),
      KPI('Staff who stay', '%', 'up', 'rate', 'Staff still here after a year'),
      KPI('Onboarding finished on time', '%', 'up', 'rate'),
      KPI('Reviews completed on time', '%', 'up', 'rate'),
      KPI('Training sessions held', 'sessions', 'up', 'total'),
    ],
  },
  {
    match: /operation|logistic|deliver|dispatch|store|warehouse|procure|supply/i,
    kpis: [
      KPI('Orders delivered on time', '%', 'up', 'rate'),
      KPI('Orders fulfilled', 'orders', 'up', 'total'),
      KPI('Stock-outs', 'times', 'down', 'total', 'Times an item ran out'),
      KPI('Cost per delivery', '₦', 'down', 'rate'),
    ],
  },
  {
    match: /production|factory|manufactur|quality|kitchen/i,
    kpis: [
      KPI('Units produced', 'units', 'up', 'total'),
      KPI('Defect rate', '%', 'down', 'rate'),
      KPI('Machine downtime', 'hours', 'down', 'total'),
      KPI('Waste', '%', 'down', 'rate'),
    ],
  },
  {
    match: /\bit\b|tech|engineer|software|digital|ict|develop/i,
    kpis: [
      KPI('Support tickets resolved', 'tickets', 'up', 'total'),
      KPI('System uptime', '%', 'up', 'rate'),
      KPI('Projects delivered on time', '%', 'up', 'rate'),
      KPI('Average hours to fix', 'hours', 'down', 'rate'),
    ],
  },
  {
    match: /management|executive|leadership|director|board/i,
    kpis: [
      KPI('Company revenue', '₦', 'up', 'total'),
      KPI('Profit margin', '%', 'up', 'rate'),
      KPI('Team reviews done on time', '%', 'up', 'rate'),
      KPI('Staff who stay', '%', 'up', 'rate'),
    ],
  },
];

// For every department (or any company-wide KPI)
export const GENERAL_KPIS = [
  KPI('Tasks finished on time', '%', 'up', 'rate', 'From Tasks: done by the due date'),
  KPI('Attendance', '%', 'up', 'rate', 'Working days present'),
  KPI('Daily reports sent', '%', 'up', 'rate', 'From Reports'),
];

export function suggestionsFor(departmentName) {
  const matched = KPI_LIBRARY.filter((l) => l.match.test(departmentName || '')).flatMap((l) => l.kpis);
  const seen = new Set();
  return [...matched, ...GENERAL_KPIS].filter((k) => !seen.has(k.name) && seen.add(k.name));
}
