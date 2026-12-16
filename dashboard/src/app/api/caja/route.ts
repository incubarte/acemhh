import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { withPermission } from "@/lib/authMiddleware";
import {
  groupIncomeByDay,
  type IncomeItem,
  IncomeKinds,
  type IncomeKind,
  isCashPayment,
} from "@/lib/cashflow";

export type CajaUser = {
  id: string;
  name: string;
  balance: number;
};

export type PendingHandoff = {
  id: string;
  amount: number;
  from_user: string;
  to_user: string;
  from_name: string;
  to_name: string;
  created_at: string;
};

type FlowKind =
  | {
    kind: "income";
    name: string;
    amount: number;
    count: number;
    slot: string;
    /** Training, dues or tournament money. */
    income: IncomeKind;
    /** Bank income is listed but moves no caja. */
    is_cash: boolean;
    /** Each payment of the group, for the breakdown the screen opens. */
    items: IncomeItem[];
  }
  /** Money with no player behind it (a colecta): one entry each, never
   * grouped, always cash. */
  | { kind: "other income"; name: string; amount: number; concept: string; notes: string | null }
  | { kind: "expense"; name: string; amount: number; concept: string; notes: string | null; is_cash: boolean; team: string | null; match_date: string | null; match_code: string | null }
  | { kind: "handoff"; from_name: string; to_name: string; amount: number };

/** A movement before the running balance is known. */
type Movement = FlowKind & {
  at: string;
  /** How this movement changed the caja being viewed. */
  delta: number;
};

/** The caja right after the movement. */
export type FlowEntry = Movement & { balanceAfter: number };

const HistoryLimit = 100;

// Movements before the caja existed are folded into the opening balance: those
// payments were collected and long since spent, but the matching expenses and
// handoffs were never recorded, so listing them is noise. The running balance
// still starts from them, so every figure on screen adds up.
const HistoryFrom = "2026-08-01";

// Balances are derived, never stored:
//   caja(admin) = cash payments they registered
//               + other income they received
//               - cash expenses they paid
//               - handoffs given + handoffs received (accepted only)
export const GET = withPermission('api', '/api/caja', 'GET', async (sess, req) => {
  const s = supabaseAdmin();
  // ?user=<uuid> narrows every figure to that admin's caja; without it the
  // view is the club's, where handoffs are internal and move nothing.
  const params = new URL(req.url).searchParams;
  const scope = params.get("user");
  // ?kind=training|dues|tournament|other lists only that income. Balances are not
  // affected: the caja is what it is, the filter only picks what to show.
  const kindParam = params.get("kind");
  const kindFilter = (IncomeKinds as readonly string[]).includes(kindParam ?? "")
    ? kindParam as IncomeKind
    : null;

  const [usersRes, paymentsRes, incomesRes, expensesRes, handoffsRes, playersRes] = await Promise.all([
    s.from("users").select("id,first_name,last_name,groups"),
    // Bank payments (dues, transfers) come along too: they are listed, and they
    // just never enter a caja.
    s.from("payments")
      .select("id,player_id,registered_by_user_id,amount,created_at,slot_weekday,slot_hour,concept,is_cash,notes")
      .not("registered_by_user_id", "is", null)
      // A $0 playoff payment marks a debt; no money changed hands.
      .gt("amount", 0),
    s.from("incomes").select("received_by,amount,concept,notes,created_at"),
    s.from("expenses").select("paid_by,amount,concept,notes,is_cash,created_at,teams(name),matches(code,played_on)"),
    s.from("cash_handoffs").select("id,amount,from_user,to_user,created_at,accepted_at"),
    // Only for the names in each group's breakdown.
    s.from("players").select("id,name,last_name"),
  ]);

  const firstError = usersRes.error ?? paymentsRes.error ?? incomesRes.error ??
    expensesRes.error ?? handoffsRes.error ?? playersRes.error;
  if (firstError) return new NextResponse(firstError.message, { status: 500 });

  const admins = (usersRes.data ?? []).filter((u) => (u.groups ?? []).length > 0);
  const nameOf = new Map(admins.map((u) => [
    u.id,
    `${u.first_name}${u.last_name ? ` ${u.last_name}` : ""}`,
  ]));

  const balances = new Map<string, number>(admins.map((u) => [u.id, 0]));
  const add = (userId: string | null, delta: number) => {
    if (!userId || !balances.has(userId)) return;
    balances.set(userId, balances.get(userId)! + delta);
  };

  const playerName = new Map((playersRes.data ?? []).map((p) => [
    p.id,
    `${p.last_name}, ${p.name}`,
  ]));

  for (const p of paymentsRes.data ?? []) {
    if (isCashPayment(p)) add(p.registered_by_user_id, Number(p.amount));
  }
  for (const i of incomesRes.data ?? []) {
    add(i.received_by, Number(i.amount));
  }
  for (const e of expensesRes.data ?? []) {
    if (e.is_cash) add(e.paid_by, -Number(e.amount));
  }

  const pending: PendingHandoff[] = [];
  // Movements with the delta they apply to the caja in scope. Entries that do
  // not touch it at all are left out.
  const movements: Movement[] = [];

  for (const h of handoffsRes.data ?? []) {
    if (!h.accepted_at) {
      pending.push({
        id: h.id,
        amount: Number(h.amount),
        from_user: h.from_user,
        to_user: h.to_user,
        from_name: nameOf.get(h.from_user) ?? "?",
        to_name: nameOf.get(h.to_user) ?? "?",
        created_at: h.created_at,
      });
      continue;
    }

    const amount = Number(h.amount);
    add(h.from_user, -amount);
    add(h.to_user, amount);

    // For the club as a whole a handoff is internal: it moves nothing.
    const delta = !scope ? 0 : h.from_user === scope ? -amount : h.to_user === scope ? amount : null;
    if (delta === null) continue;
    movements.push({
      kind: "handoff",
      at: h.created_at,
      delta,
      from_name: nameOf.get(h.from_user) ?? "?",
      to_name: nameOf.get(h.to_user) ?? "?",
      amount,
    });
  }

  // Income entries: one per collector per slot per collection day
  // (5am → 5am, BA).
  const incomeGroups = groupIncomeByDay((paymentsRes.data ?? []).map((p) => ({
    user_id: p.registered_by_user_id!,
    amount: Number(p.amount),
    created_at: p.created_at,
    slot_weekday: p.slot_weekday,
    slot_hour: p.slot_hour,
    concept: p.concept,
    is_cash: p.is_cash,
    id: p.id,
    player: playerName.get(p.player_id) ?? "?",
    notes: p.notes,
  })));
  for (const g of incomeGroups) {
    if (scope && g.user_id !== scope) continue;
    movements.push({
      kind: "income",
      at: g.start,
      delta: g.is_cash ? g.amount : 0,
      name: nameOf.get(g.user_id) ?? "?",
      amount: g.amount,
      count: g.count,
      slot: g.slot,
      income: g.kind,
      is_cash: g.is_cash,
      items: g.items,
    });
  }

  for (const i of incomesRes.data ?? []) {
    if (scope && i.received_by !== scope) continue;
    movements.push({
      kind: "other income",
      at: i.created_at,
      delta: Number(i.amount),
      name: nameOf.get(i.received_by) ?? "?",
      amount: Number(i.amount),
      concept: i.concept,
      notes: i.notes,
    });
  }

  for (const e of expensesRes.data ?? []) {
    if (scope && e.paid_by !== scope) continue;
    movements.push({
      kind: "expense",
      at: e.created_at,
      // A bank-paid expense is club money leaving, but never out of a caja.
      delta: e.is_cash ? -Number(e.amount) : 0,
      name: nameOf.get(e.paid_by) ?? "?",
      amount: Number(e.amount),
      concept: e.concept,
      notes: e.notes,
      is_cash: e.is_cash,
      team: (e.teams as { name?: string } | null)?.name ?? null,
      match_date: (e.matches as { played_on?: string } | null)?.played_on ?? null,
      match_code: (e.matches as { code?: string } | null)?.code ?? null,
    });
  }

  // Oldest first, so the running balance reads as a ledger.
  movements.sort((a, b) => a.at.localeCompare(b.at));

  // Everything before the cutoff — plus any overflow past the display limit —
  // becomes the opening balance, so the first listed movement starts from a
  // figure that already accounts for it.
  const shown = movements.filter((m) =>
    m.at >= HistoryFrom &&
    (kindFilter === null ||
      (m.kind === "income" && m.income === kindFilter) ||
      (m.kind === "other income" && kindFilter === "other"))
  );
  const foldedCount = movements.length - shown.length +
    Math.max(0, shown.length - HistoryLimit);
  const displayed = shown.slice(-HistoryLimit);
  const firstShownAt = displayed[0]?.at;
  let opening = 0;
  for (const m of movements) {
    if (firstShownAt === undefined || m.at < firstShownAt) opening += m.delta;
  }

  let running = opening;
  const history: FlowEntry[] = displayed.map((m) => {
    running += m.delta;
    return { ...m, balanceAfter: running };
  });

  const users: CajaUser[] = admins
    .map((u) => ({ id: u.id, name: nameOf.get(u.id)!, balance: balances.get(u.id)! }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return NextResponse.json({
    me: sess.id,
    scope,
    kind: kindFilter,
    users,
    pending,
    opening,
    /** How many older movements the opening balance stands for. */
    openingCount: foldedCount,
    history,
  });
});
