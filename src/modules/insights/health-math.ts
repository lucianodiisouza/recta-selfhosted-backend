/**
 * Pure math behind the financial health view (no database): projected cash timeline, how much is
 * free to spend, category pace, budget suggestions and statement description matching.
 *
 * Days are calendar days as `YYYY-MM-DD` strings (the household lives in America/Sao_Paulo; the
 * server sets TZ accordingly), so comparisons are plain string comparisons.
 */

export type Day = string; // YYYY-MM-DD

export function addDays(day: Day, n: number): Day {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: Day, to: Day): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function lastDayOfMonth(day: Day): Day {
  const [y, m] = day.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
}

export function monthOf(day: Day): string {
  return day.slice(0, 7);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y!, m! - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export function daysInMonth(month: string): number {
  return Number(lastDayOfMonth(`${month}-01`).slice(8, 10));
}

/**
 * End of the planning horizon: the last day of this month, or of next month when fewer than 7
 * days are left (a 3-day horizon says nothing useful about the bills right after it).
 */
export function horizonEnd(today: Day): Day {
  const end = lastDayOfMonth(today);
  return daysBetween(today, end) < 6 ? lastDayOfMonth(addDays(end, 1)) : end;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

export type CashEventKind = 'bill' | 'income' | 'card_invoice' | 'recurring_bill' | 'recurring_income';

export interface CashEvent {
  /** Day it hits the balance; overdue items are moved to today. */
  date: Day;
  /** Original due day (before moving overdue items to today). */
  dueDate: Day;
  /** Signed: income positive, outflow negative. */
  amount: number;
  kind: CashEventKind;
  label: string;
  overdue: boolean;
  transactionId?: string;
  recurringTransactionId?: string;
  accountId?: string;
  categoryName?: string | null;
}

export interface TimelineDay {
  date: Day;
  balance: number;
  inflow: number;
  outflow: number;
  events: CashEvent[];
}

export interface CashProjection {
  startBalance: number;
  timeline: TimelineDay[];
  expectedIncome: number;
  committed: number;
  endBalance: number;
  lowest: { date: Day; balance: number };
  /** What can be spent today without the projected balance going below zero on any day. */
  freeToSpend: number;
  daysLeft: number;
  perDay: number;
  perWeek: number;
  /** First day the projected balance closes negative, if any. */
  firstNegativeDay: Day | null;
  /**
   * When today's free amount is low because income is still to come: what becomes free from the
   * next income day on (lowest balance from that day to the end) and the daily amount after it.
   */
  afterNextIncome: { date: Day; freeToSpend: number; daysLeft: number; perDay: number } | null;
}

/**
 * Day-by-day projected balance from `today` to `end` (inclusive). Events before today are
 * treated as due today (an overdue bill still has to be paid); events after `end` are ignored.
 * Each day nets its inflows and outflows (a salary and a bill on the same day do not dip).
 */
export function projectCash(startBalance: number, events: CashEvent[], today: Day, end: Day): CashProjection {
  const byDay = new Map<Day, CashEvent[]>();
  for (const e of events) {
    const date = e.date < today ? today : e.date;
    if (date > end) continue;
    const list = byDay.get(date) ?? [];
    list.push({ ...e, date });
    byDay.set(date, list);
  }

  const timeline: TimelineDay[] = [];
  let balance = startBalance;
  let firstNegativeDay: Day | null = null;
  let expectedIncome = 0;
  let committed = 0;
  for (let day = today; day <= end; day = addDays(day, 1)) {
    const dayEvents = (byDay.get(day) ?? []).sort((a, b) => a.amount - b.amount);
    let inflow = 0;
    let outflow = 0;
    for (const e of dayEvents) {
      if (e.amount >= 0) inflow += e.amount;
      else outflow += -e.amount;
    }
    expectedIncome += inflow;
    committed += outflow;
    balance = balance + inflow - outflow;
    if (firstNegativeDay === null && balance < -0.005) firstNegativeDay = day;
    timeline.push({ date: day, balance: round2(balance), inflow: round2(inflow), outflow: round2(outflow), events: dayEvents });
  }

  const lowestFrom = (from: number) =>
    timeline.slice(from).reduce((low, d) => (d.balance < low.balance ? { date: d.date, balance: d.balance } : low), {
      date: timeline[from]!.date,
      balance: timeline[from]!.balance,
    });
  // Today's money before anything else happens also counts: spending it now is what we measure.
  const lowest = timeline.length ? lowestFrom(0) : { date: today, balance: startBalance };
  const daysLeft = daysBetween(today, end) + 1;
  const freeToSpend = Math.max(0, round2(lowest.balance));

  let afterNextIncome: CashProjection['afterNextIncome'] = null;
  const nextIncomeIdx = timeline.findIndex((d, i) => i > 0 && d.inflow > 0);
  if (nextIncomeIdx > 0) {
    const low = lowestFrom(nextIncomeIdx);
    const free = Math.max(0, round2(low.balance));
    const left = timeline.length - nextIncomeIdx;
    if (free > freeToSpend) {
      afterNextIncome = { date: timeline[nextIncomeIdx]!.date, freeToSpend: free, daysLeft: left, perDay: round2(free / left) };
    }
  }

  return {
    startBalance: round2(startBalance),
    timeline,
    expectedIncome: round2(expectedIncome),
    committed: round2(committed),
    endBalance: round2(balance),
    lowest: { date: lowest.date, balance: round2(lowest.balance) },
    freeToSpend,
    daysLeft,
    perDay: round2(freeToSpend / daysLeft),
    perWeek: round2((freeToSpend / daysLeft) * 7),
    firstNegativeDay,
    afterNextIncome,
  };
}

// ---------------------------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------------------------

export type SpendingKind = 'fixed' | 'essential' | 'lifestyle';

const FIXED = new Set(['HOUSING', 'EDUCATION', 'UTILITIES', 'SUBSCRIPTIONS']);
const ESSENTIAL = new Set(['GROCERIES', 'FUEL', 'PHARMACY', 'HEALTHCARE', 'TRANSPORTATION']);

/**
 * Fixed when it is a classic fixed bill or its recurrences make up most of it (a R$ 750 rule does
 * not make R$ 9.000 of "other expenses" fixed); essential; or lifestyle.
 */
export function spendingKind(categoryName: string, hasRecurring: boolean, monthlyTotals: number[], recurringMonthly?: number): SpendingKind {
  if (FIXED.has(categoryName)) return 'fixed';
  if (hasRecurring && (recurringMonthly === undefined || recurringMonthly >= 0.7 * mean(monthlyTotals))) return 'fixed';
  if (ESSENTIAL.has(categoryName)) return 'essential';
  // Same amount every month (low variation, present in all months) behaves like a fixed bill.
  if (monthlyTotals.length >= 3 && monthlyTotals.every((v) => v > 0)) {
    const avg = mean(monthlyTotals);
    const sd = Math.sqrt(mean(monthlyTotals.map((v) => (v - avg) ** 2)));
    if (avg > 0 && sd / avg < 0.1) return 'fixed';
  }
  return 'lifestyle';
}

export function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Rounds up to a "planning" number: multiples of 50 (of 10 under 200). */
export function roundPlan(n: number): number {
  if (n <= 0) return 0;
  const step = n < 200 ? 10 : 50;
  return Math.ceil(n / step) * step;
}

export interface CategoryHistory {
  categoryName: string;
  /** Totals of the history months, oldest first (0 for months without spending). */
  monthlyTotals: number[];
  hasRecurring: boolean;
  /** Monthly amount of the category's active recurrences. */
  recurringMonthly: number;
}

export interface CategorySuggestion {
  categoryName: string;
  kind: SpendingKind;
  average: number;
  monthlyTotals: number[];
  suggested: number;
  /** Why the suggestion is what it is: "average", "recurring", "cut_10" ... */
  basis: 'average' | 'recurring' | 'reduce' | 'fit_income';
}

/**
 * Budget suggestion per category from what was really spent. Fixed bills keep their amount
 * (or the recurrence's, if higher), essentials keep the average and lifestyle categories get a
 * 10% cut. When the total does not fit `expectedIncome`, lifestyle categories are cut further,
 * never below half of their average.
 */
export function suggestBudgets(history: CategoryHistory[], expectedIncome: number): {
  categories: CategorySuggestion[];
  total: number;
  gap: number;
} {
  const categories: CategorySuggestion[] = history
    .map((h) => {
      const kind = spendingKind(h.categoryName, h.hasRecurring, h.monthlyTotals, h.recurringMonthly);
      const average = mean(h.monthlyTotals);
      let suggested: number;
      let basis: CategorySuggestion['basis'];
      if (kind === 'fixed') {
        suggested = Math.max(average, h.recurringMonthly);
        basis = h.recurringMonthly > average ? 'recurring' : 'average';
      } else if (kind === 'essential') {
        suggested = Math.max(average, h.recurringMonthly);
        basis = 'average';
      } else {
        suggested = Math.max(average * 0.9, h.recurringMonthly);
        basis = 'reduce';
      }
      return { categoryName: h.categoryName, kind, average: round2(average), monthlyTotals: h.monthlyTotals.map(round2), suggested: roundPlan(suggested), basis };
    })
    .filter((c) => c.suggested > 0);

  let total = categories.reduce((s, c) => s + c.suggested, 0);
  if (expectedIncome > 0 && total > expectedIncome) {
    const lifestyle = categories.filter((c) => c.kind === 'lifestyle');
    const room = lifestyle.reduce((s, c) => s + (c.suggested - roundPlan(c.average * 0.5)), 0);
    const needed = total - expectedIncome;
    if (room > 0) {
      const share = Math.min(1, needed / room);
      for (const c of lifestyle) {
        const floor = roundPlan(c.average * 0.5);
        c.suggested = roundPlan(c.suggested - (c.suggested - floor) * share);
        c.basis = 'fit_income';
      }
      total = categories.reduce((s, c) => s + c.suggested, 0);
    }
  }
  categories.sort((a, b) => b.suggested - a.suggested);
  return { categories, total, gap: round2(Math.max(0, total - expectedIncome)) };
}

/**
 * Where the month is heading for one category. Fixed bills land at max(spent, average);
 * variable spending is extrapolated by pace once a few days and purchases have passed.
 */
export function projectCategory(spent: number, kind: SpendingKind, average: number, dayOfMonth: number, monthDays: number, count = 99): number {
  if (kind === 'fixed') return Math.max(spent, average);
  // Too early, or one-off payments (a commission, a trip): no pace to extrapolate.
  if (dayOfMonth < 5 || count < 4) return Math.max(spent, average);
  return (spent / dayOfMonth) * monthDays;
}

// ---------------------------------------------------------------------------------------------
// Statement descriptions
// ---------------------------------------------------------------------------------------------

const NOISE = [
  /\b(compra|pagamento|pagto|pgto|transferencia|transf|pix|ted|doc|debito|credito|cartao|no|na|em|de|do|da|dos|das|para|pelo|pela|por|enviad[oa]|recebid[oa]|aprovad[oa]|realizad[oa]|efetuad[oa]|automatico|online|via|nupay|boleto|fatura|parcela|parc|ltda|sa|me|eireli)\b/g,
];

/**
 * Stable key of a statement or transaction description, to recognise the same merchant across
 * imports: lowercase, no accents, no digits, no payment wording, first 3 meaningful words.
 */
export function descriptionKey(description: string | null | undefined): string {
  if (!description) return '';
  let s = description
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    // Card processor prefixes: "MEP*MASTERCHEFF", "PAG*Loja", "MP *Fulano".
    .replace(/\b[a-z]{2,5} ?\*/g, ' ')
    .replace(/[^a-z\s]/g, ' ');
  for (const re of NOISE) s = s.replace(re, ' ');
  const words = s.split(/\s+/).filter((w) => w.length > 1);
  return words.slice(0, 3).join(' ');
}

/**
 * Keys to try, most specific first: the 3-word key, then 2 words, then the first word alone when
 * it is distinctive enough (4+ letters). "MASTERCHEFF" finds "MEP*MASTERCHEFF BURGUE"'s category.
 */
export function descriptionKeys(description: string | null | undefined): string[] {
  const words = descriptionKey(description).split(' ').filter(Boolean);
  const keys: string[] = [];
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    if (n === 1 && words[0]!.length < 4) break;
    keys.push(words.slice(0, n).join(' '));
  }
  return keys;
}

const KEYWORD_RULES: Array<[RegExp, string]> = [
  [/\b(ifood|rappi|ze delivery|aiqfome)\b/, 'FOOD'],
  [/\b(uber|99 ?app|99pop|cabify|metro|onibus|estaciona|parking|sem parar|veloe|conectcar)\b/, 'TRANSPORTATION'],
  [/\b(posto|shell|ipiranga|petrobras|br mania|combustivel)\b/, 'FUEL'],
  [/\b(drogaria|drogasil|raia|pague menos|panvel|farmacia)\b/, 'PHARMACY'],
  [/\b(amazon|mercado livre|mercadolivre|shopee|aliexpress|shein|magalu|americanas)\b/, 'ONLINE_SHOPPING'],
  [/\b(carrefour|pao de acucar|assai|atacadao|supermercado|mercado|hortifruti|sams club)\b/, 'GROCERIES'],
  [/\b(netflix|spotify|disney|hbo|prime video|amazon prime|youtube|apple com bill|icloud|google one|chatgpt|openai|claude|anthropic|deezer|globoplay|paramount)\b/, 'SUBSCRIPTIONS'],
  [/\b(restaurante|lanchonete|pizzaria|burger|mcdonalds|outback|madero|cafe|padaria|churrascaria|sushi)\b/, 'RESTAURANT'],
  [/\b(aluguel|condominio|iptu|quintoandar)\b/, 'HOUSING'],
  [/\b(enel|cemig|sabesp|copasa|claro|vivo|internet|energia eletrica|comgas)\b/, 'UTILITIES'],
  [/\b(escola|colegio|faculdade|curso|udemy|alura)\b/, 'EDUCATION'],
  [/\b(unimed|amil|hapvida|bradesco saude|sulamerica|hospital|clinica|laboratorio|medico|dentista)\b/, 'HEALTHCARE'],
  [/\b(renner|riachuelo|zara|cea|nike|adidas|centauro|netshoes)\b/, 'CLOTHING'],
  [/\b(cinema|ingresso|sympla|steam|playstation|xbox|nintendo|bet|bets|aposta|blaze|betano|pixbet)\b/, 'ENTERTAINMENT'],
  [/\b(salario|folha|pagamento salario)\b/, 'SALARY'],
];

/** Category guessed from merchant words, or null. Used only when the history has no match. */
export function keywordCategory(description: string | null | undefined, isIncome: boolean): string | null {
  if (!description) return null;
  const s = description.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const [re, cat] of KEYWORD_RULES) {
    if (!re.test(s)) continue;
    if ((cat === 'SALARY') === isIncome) return cat;
  }
  return null;
}

const BETTING = /\b(bets?|aposta|apostas|blaze|pixbet|betano|sportingbet|bet365|estrelabet|estrela bet|esportes da sorte|novibet|superbet|br4bet|betnacional|tigrinho)\b/i;

export function looksLikeBetting(description: string | null | undefined): boolean {
  return !!description && BETTING.test(description.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
}
