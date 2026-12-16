// Los playoffs de un equipo y lo que pagó cada jugador por cada uno.
//
// No es una cuota: el partido se divide entre los que fueron y el monto lo
// define el cobrador en el momento. Un pago de $0 es "fue y no trajo plata":
// deja marcado que debe ese partido. El que no fue no tiene pago y no debe.

import type { SupabaseClient } from "@supabase/supabase-js";

export const PlayoffConcept = "tournament playoff";

export type PlayoffMatch = {
  id: string;
  code: string;
  /** YYYY-MM-DD */
  played_on: string;
  /** SF1, FINAL, TERCERO... como la publica la liga. */
  stage: string;
  rival: string;
};

export type PlayoffPayment = {
  id: string;
  match_id: string;
  amount: number;
  notes: string | null;
  created_at: string;
  registered_by: string;
};

/** Cómo quedó un jugador con un partido. */
export type PlayoffStatus = "paid" | "owed" | "none";

/** Con algún pago de más de cero, pagó; con sólo pagos de $0, debe; sin
 * pagos, no hay compromiso. Un pago posterior salda el $0 anterior. */
export function playoffStatus(payments: PlayoffPayment[], matchId: string): PlayoffStatus {
  const mine = payments.filter((p) => p.match_id === matchId);
  if (mine.some((p) => p.amount > 0)) return "paid";
  return mine.length > 0 ? "owed" : "none";
}

/** Los partidos que el jugador quedó debiendo. */
export function owedPlayoffs(matches: PlayoffMatch[], payments: PlayoffPayment[]): PlayoffMatch[] {
  return matches.filter((m) => playoffStatus(payments, m.id) === "owed");
}

/** Los playoffs del equipo, por fecha. */
export async function playoffsForTeam(s: SupabaseClient, teamId: string): Promise<PlayoffMatch[]> {
  const { data, error } = await s
    .from("matches")
    .select("id,code,played_on,starts_at,stage,home_team_id,home_name,away_team_id,away_name,home:teams!matches_home_team_id_fkey(name),away:teams!matches_away_team_id_fkey(name)")
    .not("stage", "is", null)
    .or(`home_team_id.eq.${teamId},away_team_id.eq.${teamId}`)
    .order("played_on")
    .order("starts_at");
  if (error) throw new Error("matches: " + error.message);
  type Side = { name: string } | { name: string }[] | null;
  const nameOf = (side: Side) => (Array.isArray(side) ? side[0]?.name : side?.name) ?? null;
  return (data ?? []).map((m) => {
    const home = m.home_team_id === teamId;
    const rival = home
      ? (m.away_name ?? nameOf(m.away as Side))
      : (m.home_name ?? nameOf(m.home as Side));
    return {
      id: String(m.id),
      code: String(m.code),
      played_on: String(m.played_on),
      stage: String(m.stage),
      rival: rival ?? "?",
    };
  });
}

/** Los pagos de playoff del equipo, agrupados por jugador. */
export async function playoffPaymentsByPlayer(
  s: SupabaseClient,
  teamId: string,
): Promise<Map<string, PlayoffPayment[]>> {
  const { data, error } = await s
    .from("payments")
    .select("id,player_id,match_id,amount,notes,created_at,registered_by")
    .eq("team_id", teamId)
    .eq("concept", PlayoffConcept)
    .order("created_at");
  if (error) throw new Error("payments: " + error.message);
  const out = new Map<string, PlayoffPayment[]>();
  for (const p of data ?? []) {
    const key = String(p.player_id);
    const list = out.get(key) ?? [];
    list.push({
      id: String(p.id),
      match_id: String(p.match_id),
      amount: Number(p.amount),
      notes: p.notes ? String(p.notes) : null,
      created_at: String(p.created_at),
      registered_by: String(p.registered_by),
    });
    out.set(key, list);
  }
  return out;
}
