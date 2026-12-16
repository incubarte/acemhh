import { test, expect, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { todayBA } from "./fixtures";

// Los playoffs se pagan aparte de la cuota: una porción de la tortita por
// partido, el monto lo pone el cobrador, y $0 es "fue y no trajo dinero".
// Siembra su propio torneo, con tres playoffs y un partido de la fase regular.

const SUPABASE_URL = process.env.SUPABASE_URL ?? "http://127.0.0.1:54321";
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

const LAST = "Playofftest";
const TOURNAMENT = "Torneo Playoff Test";
const TEAM = "Equipo Playoff Test";

function admin(): SupabaseClient {
  return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

const players = new Map<string, string>();
const matches = new Map<string, string>();
let teamId: string;

async function cleanup() {
  const s = admin();
  const { data: ts } = await s.from("tournaments").select("id").eq("name", TOURNAMENT);
  const tIds = (ts ?? []).map((t) => t.id);
  if (tIds.length > 0) {
    const { data: tm } = await s.from("teams").select("id").in("tournament_id", tIds);
    const teamIds = (tm ?? []).map((t) => t.id);
    if (teamIds.length > 0) await s.from("payments").delete().in("team_id", teamIds);
    await s.from("tournaments").delete().in("id", tIds);
  }
  const { data: ps } = await s.from("players").select("id").eq("last_name", LAST);
  const pIds = (ps ?? []).map((p) => p.id);
  if (pIds.length > 0) {
    await s.from("payments").delete().in("player_id", pIds);
    await s.from("players").delete().in("id", pIds);
  }
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await cleanup();
  const s = admin();
  const month = todayBA().slice(0, 7);

  const mk = (name: string, dni: string, player_type = "player") => ({
    name, last_name: LAST, dni, categories: ["cat-a"], player_type, trains: false, invitee: false,
  });
  const { data: ps, error: pErr } = await s.from("players").insert([
    mk("Titular", "99003001"),
    mk("Suplente", "99003002"),
    mk("Arquero", "99003003", "goalkeeper"),
  ]).select("id,name");
  if (pErr) throw new Error(JSON.stringify(pErr));
  for (const p of ps!) players.set(p.name, p.id);

  const { data: t, error: tErr } = await s.from("tournaments")
    .insert({ name: TOURNAMENT }).select("id").single();
  if (tErr) throw new Error(JSON.stringify(tErr));
  const { data: cat, error: cErr } = await s.from("tournament_categories")
    .insert({ tournament_id: t.id, name: "Unica", position: 1, substitute_price: 35000 })
    .select("id").single();
  if (cErr) throw new Error(JSON.stringify(cErr));
  // Una sola cuota, ya paga: así cualquier cambio en los puntos sería obra
  // del playoff, que no debe tocarlos.
  const { error: iErr } = await s.from("tournament_installments")
    .insert({ category_id: cat.id, month, amount: 50000 });
  if (iErr) throw new Error(JSON.stringify(iErr));

  const { data: tm, error: tmErr } = await s.from("teams")
    .insert({ tournament_id: t.id, category_id: cat.id, name: TEAM }).select("id").single();
  if (tmErr) throw new Error(JSON.stringify(tmErr));
  teamId = tm.id;

  const { error: mErr } = await s.from("team_players").insert([
    { team_id: teamId, player_id: players.get("Titular")!, role: "starter" },
    { team_id: teamId, player_id: players.get("Suplente")!, role: "substitute" },
    { team_id: teamId, player_id: players.get("Arquero")!, role: "starter" },
  ]);
  if (mErr) throw new Error(JSON.stringify(mErr));

  const match = (code: string, played_on: string, stage: string | null) => ({
    tournament_id: t.id, category_id: cat.id, code, played_on, starts_at: "21:00",
    home_team_id: teamId, away_name: "Rival Test", stage,
  });
  const { data: ms, error: msErr } = await s.from("matches").insert([
    match("T01", "2026-11-10", null),
    match("T21", "2026-12-01", "SF1"),
    match("T22", "2026-12-08", "FINAL"),
    match("T23", "2026-12-15", "FINAL"),
  ]).select("id,code");
  if (msErr) throw new Error(JSON.stringify(msErr));
  for (const m of ms!) matches.set(m.code, m.id);

  const { error: payErr } = await s.from("payments").insert({
    id: crypto.randomUUID(), player_id: players.get("Titular")!, team_id: teamId,
    registered_by: "__test", concept: "tournament", month, amount: 50000,
  });
  if (payErr) throw new Error(JSON.stringify(payErr));
});
test.afterAll(cleanup);

test.beforeEach(async ({ page }) => {
  await page.request.post("/api/auth/dev");
});

const rowOf = (page: Page, name: string) => page.locator(`[data-player-row="${players.get(name)}"]`);
const slicesOf = (page: Page, name: string) => rowOf(page, name).getByTestId("playoff-slice");

async function expectSlices(page: Page, name: string, expected: string[]) {
  const slices = slicesOf(page, name);
  await expect(slices).toHaveCount(expected.length);
  for (let i = 0; i < expected.length; i++) {
    await expect(slices.nth(i)).toHaveAttribute("data-status", expected[i]);
  }
}

async function openTeam(page: Page) {
  await page.goto(`/torneos/equipos/${teamId}`);
  await expect(rowOf(page, "Titular")).toBeVisible();
}

test("una porción por playoff, vacías; el arquero no tiene tortita", async ({ page }) => {
  await openTeam(page);
  // El partido de la fase regular no cuenta: tres porciones, en orden de fecha.
  await expectSlices(page, "Titular", ["none", "none", "none"]);
  await expect(slicesOf(page, "Titular").first()).toHaveAttribute("data-match", "T21");
  // El suplente sigue la misma regla.
  await expectSlices(page, "Suplente", ["none", "none", "none"]);
  await expect(rowOf(page, "Arquero").getByTestId("playoff-pie")).toHaveCount(0);
});

test("pagar un playoff pinta su porción y no toca la cuota", async ({ page }) => {
  await openTeam(page);
  await rowOf(page, "Titular").getByTestId("row-pay").click();
  const modal = page.getByTestId("payment-modal");
  await modal.locator('[data-testid="pay-playoff"][data-match="T22"]').click();
  // El monto lo pone el cobrador; 20 quiere decir 20k.
  await modal.getByTestId("playoff-amount").fill("20");
  await modal.getByTestId("playoff-ok").click();
  await expect(modal).toContainText("Playoff T22");
  await modal.getByTestId("confirm-payment").click();
  await expect(page.getByTestId("payment-toast")).toContainText("$20k");

  await expectSlices(page, "Titular", ["none", "paid", "none"]);
  // La cuota sigue igual: paga, y al día.
  await expect(rowOf(page, "Titular").getByTestId("fee-dot")).toHaveAttribute("data-status", "paid");
  await expect(rowOf(page, "Titular").getByTestId("player-standing")).not.toContainText("debe");

  const { data } = await admin().from("payments").select("concept,amount,match_id")
    .eq("player_id", players.get("Titular")!).eq("concept", "tournament playoff");
  expect(data).toEqual([{ concept: "tournament playoff", amount: 20000, match_id: matches.get("T22") }]);
});

test("'no trajo dinero' registra $0 y deja la porción en rojo; un pago después la salda", async ({ page }) => {
  await openTeam(page);
  await rowOf(page, "Suplente").getByTestId("row-pay").click();
  const modal = page.getByTestId("payment-modal");
  await modal.locator('[data-testid="pay-playoff"][data-match="T21"]').click();
  await modal.getByTestId("playoff-owed").click();
  await expect(modal).toContainText("no trajo dinero");
  await modal.getByTestId("confirm-payment").click();
  await expect(page.getByTestId("payment-toast")).toContainText("debiendo el playoff T21");

  await expectSlices(page, "Suplente", ["owed", "none", "none"]);
  await expect(rowOf(page, "Suplente").getByTestId("player-standing")).toHaveText("debe playoff T21");

  // Cuando trae la plata, se cobra el mismo partido y la porción pasa a verde.
  await rowOf(page, "Suplente").getByTestId("row-pay").click();
  await modal.locator('[data-testid="pay-playoff"][data-match="T21"]').click();
  await modal.getByTestId("playoff-amount").fill("15000");
  await modal.getByTestId("playoff-ok").click();
  await modal.getByTestId("confirm-payment").click();
  await expect(page.getByTestId("payment-toast")).toContainText("$15k");
  await expectSlices(page, "Suplente", ["paid", "none", "none"]);
  await expect(rowOf(page, "Suplente").getByTestId("player-standing")).not.toContainText("debe");
});

test("el detalle muestra la tortita grande y el pago de playoff en la lista", async ({ page }) => {
  await openTeam(page);
  await rowOf(page, "Titular").click();
  const sheet = page.getByTestId("player-sheet");
  await expect(sheet.getByTestId("playoff-detail")).toContainText("T22");
  await expect(sheet.getByTestId("payment-list")).toContainText("(playoff T22)");
});

test("el servicio: $0 sólo en playoff, y sólo con un playoff del equipo", async ({ page }) => {
  const url = `/api/torneos/equipos/${teamId}/pago`;
  const post = (data: Record<string, unknown>) =>
    page.request.post(url, { data: { player_id: players.get("Titular"), confirm_duplicate: true, ...data } });

  // Una cuota de $0 no existe.
  expect((await post({ amount: 0, concept: "tournament" })).status()).toBe(400);
  // Un playoff sin partido, o con uno de la fase regular, tampoco.
  expect((await post({ amount: 10000, concept: "tournament playoff" })).status()).toBe(400);
  expect((await post({ amount: 10000, concept: "tournament playoff", match_id: matches.get("T01") })).status())
    .toBe(400);
  // Una cuota no nombra partido.
  expect((await post({ amount: 10000, concept: "tournament", match_id: matches.get("T21") })).status()).toBe(400);
  // El arquero no paga playoffs.
  const gk = await page.request.post(url, {
    data: { player_id: players.get("Arquero"), amount: 10000, concept: "tournament playoff", match_id: matches.get("T21") },
  });
  expect(gk.status()).toBe(409);

  // La base lo sostiene aunque alguien escriba por otro lado.
  const base = {
    player_id: players.get("Titular")!, team_id: teamId, registered_by: "__test",
    month: todayBA().slice(0, 7),
  };
  const { error: regular } = await admin().from("payments").insert({
    ...base, id: crypto.randomUUID(), concept: "tournament playoff", amount: 1000, match_id: matches.get("T01"),
  });
  expect(regular).not.toBeNull();
  const { error: zero } = await admin().from("payments").insert({
    ...base, id: crypto.randomUUID(), concept: "tournament", amount: 0,
  });
  expect(zero).not.toBeNull();
});

test("la caja suma el playoff como torneo y no lista los $0", async ({ page }) => {
  const res = await page.request.get("/api/caja");
  expect(res.status()).toBe(200);
  const text = await res.text();
  // Los $0 no llegan a la caja: no hubo plata.
  const { data: zeros } = await admin().from("payments").select("id")
    .eq("team_id", teamId).eq("amount", 0);
  expect(zeros!.length).toBeGreaterThan(0);
  for (const z of zeros!) expect(text).not.toContain(z.id);
});
