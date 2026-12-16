import crypto from "crypto";
import { test, expect, type Page } from "@playwright/test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// End-to-end money flow over the three caja screens: the dev admin registers
// an expense (hitting the low-amount check on the way) and hands cash to a
// second admin (no Telegram, magic-link login), who confirms it from the
// resumen. Balances only move after the confirmation.

const SUPABASE_URL = process.env.SUPABASE_URL ?? "http://127.0.0.1:54321";
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU";

const RECEIVER_NAME = "__test-cajero";
const EXPENSE_NOTES = "__test-egreso";
const INCOME_CONCEPT = "__test-colecta";

function admin(): SupabaseClient {
  return createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function cleanup() {
  const s = admin();
  await s.from("expenses").delete().eq("notes", EXPENSE_NOTES);
  await s.from("incomes").delete().like("concept", `${INCOME_CONCEPT}%`);
  const { data: testPlayers } = await s.from("players").select("id").eq("last_name", RECEIVER_NAME);
  const playerIds = (testPlayers ?? []).map((p) => p.id);
  if (playerIds.length > 0) {
    await s.from("payments").delete().in("player_id", playerIds);
    await s.from("attendances").delete().in("player_id", playerIds);
    await s.from("players").delete().in("id", playerIds);
  }
  const { data } = await s.from("users").select("id").eq("first_name", RECEIVER_NAME);
  const ids = (data ?? []).map((u) => u.id);
  if (ids.length === 0) return;
  await s.from("cash_handoffs").delete().or(
    `from_user.in.(${ids.join(",")}),to_user.in.(${ids.join(",")})`,
  );
  await s.from("whatsapp_login_tokens").delete().in("user_id", ids);
  await s.from("users").delete().in("id", ids);
}

async function createReceiver(): Promise<string> {
  const { data, error } = await admin().from("users")
    .insert({ first_name: RECEIVER_NAME, groups: ["WHEEL"] })
    .select("id")
    .single();
  if (error) throw new Error(JSON.stringify(error));
  return data.id;
}

async function loginAsReceiver(page: Page, userId: string) {
  const token = crypto.randomBytes(32).toString("hex");
  const { error } = await admin().from("whatsapp_login_tokens").insert({
    token_hash: crypto.createHash("sha256").update(token).digest("hex"),
    user_id: userId,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  if (error) throw new Error(JSON.stringify(error));
  await page.goto(`/api/auth/whatsapp?token=${token}`);
  await page.waitForURL("/");
}

test.beforeEach(cleanup);
test.afterEach(cleanup);

test("egreso con chequeo de monto bajo, y entrega de caja confirmada por el receptor", async ({ page, browser }) => {
  const receiverId = await createReceiver();

  await page.request.post("/api/auth/dev");
  await page.goto("/caja");
  await expect(page.getByText("Cajas del club")).toBeVisible();

  // --- Expense, tripping the low-amount dialog first.
  await page.getByRole("button", { name: "Registrar egreso" }).click();
  await page.waitForURL("**/caja/egreso");

  await page.getByLabel("Monto").fill("500");
  await page.getByLabel("Concepto").selectOption("otros");
  await page.getByLabel(/Notas/).fill(EXPENSE_NOTES);
  await page.getByRole("button", { name: "Guardar" }).click();

  // A sub-$1000 amount asks for confirmation; fix it instead.
  await expect(page.getByText("¿El monto es $500?")).toBeVisible();
  await page.getByRole("button", { name: "Corregir" }).click();
  await expect(page.getByText("¿El monto es $500?")).toHaveCount(0);

  await page.getByLabel("Monto").fill("1500");
  await page.getByRole("button", { name: "Guardar" }).click();
  await page.waitForURL("**/caja");

  const { data: expense } = await admin().from("expenses")
    .select("amount,concept,is_cash")
    .eq("notes", EXPENSE_NOTES)
    .single();
  expect(Number(expense!.amount)).toBe(1500);
  expect(expense!.concept).toBe("otros");
  expect(expense!.is_cash).toBe(true);

  // The expense shows up in the movements history.
  await expect(page.getByText(`pagó otros — ${EXPENSE_NOTES}`)).toBeVisible();

  // --- Handoff to the receiver.
  await page.getByRole("button", { name: "Entregar caja" }).click();
  await page.waitForURL("**/caja/handoff");
  await page.getByLabel("Monto").fill("1000");
  await page.getByLabel("A quién").selectOption({ label: RECEIVER_NAME });
  await page.getByRole("button", { name: "Guardar" }).click();
  await page.waitForURL("**/caja");
  await expect(page.getByText("Entregas pendientes de confirmación")).toBeVisible();
  await expect(page.getByText("pendiente", { exact: true })).toBeVisible();

  // Pending handoffs move no balances yet.
  const before = await (await page.request.get("/api/caja")).json();
  expect(before.users.find((u: { id: string }) => u.id === receiverId).balance).toBe(0);

  // --- Receiver confirms from their resumen.
  const ctx = await browser.newContext();
  const pageB = await ctx.newPage();
  await loginAsReceiver(pageB, receiverId);
  await pageB.goto("/caja");
  await expect(pageB.getByText(/→ vos/)).toBeVisible();
  await pageB.getByRole("button", { name: "Confirmar" }).click();
  await expect(pageB.getByText(/→ vos/)).toHaveCount(0);

  // Now the receiver holds club money and appears in "Cajas del club".
  const after = await (await pageB.request.get("/api/caja")).json();
  expect(after.users.find((u: { id: string }) => u.id === receiverId).balance).toBe(1000);
  await ctx.close();
});

test("el egreso con concepto 'otros' exige notas", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  await page.goto("/caja/egreso");

  await page.getByLabel("Monto").fill("5000");
  await page.getByLabel("Concepto").selectOption("otros");
  await page.getByRole("button", { name: "Guardar" }).click();

  await expect(page.getByText(/contá en las notas/)).toBeVisible();
});

// El selector arranca en el día de hoy, o en el último con partidos: con el
// reloj fijo el 19/11, es el martes 17/11 (B24 Acemhh B-Linces, C24, D10).
const Today = new Date("2026-11-19T15:00:00-03:00");
const C2 = "ce14d510-b81c-4b4a-b841-8e3453e55177";
const C1 = "877af798-ac30-499f-8912-2790eddc7a96";
const B = "a7c56b35-6caa-4edb-ba61-0ad320c2bd70";
const Linces = "f3be9f9f-b7e3-4a30-8246-1dbce85817cd";

async function matchId(code: string): Promise<string> {
  const { data } = await admin().from("matches").select("id").eq("code", code).single();
  return data!.id;
}

test("un pago de partido se elige de la agenda, día por día", async ({ page }) => {
  await page.clock.setFixedTime(Today);
  await page.request.post("/api/auth/dev");
  await page.goto("/caja/egreso");

  await page.getByLabel("Monto").fill("260000");
  await page.getByLabel("Concepto").selectOption("partidos");
  await page.getByLabel(/Notas/).fill(EXPENSE_NOTES);

  // Sin partido no se guarda.
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect(page.getByText("Elegí a qué partido va el pago")).toBeVisible();

  const day = page.getByTestId("match-day");
  const options = page.getByTestId("match-option");
  await expect(day).toHaveText("Martes 17/11");
  // B24 es entre dos equipos del club: una opción por cada uno que paga.
  await expect(options).toHaveCount(4);
  await expect(options.filter({ hasText: "Paga ACEMHH B Linces" })).toHaveCount(1);

  // Las flechas saltan a los días con partidos.
  await page.getByRole("button", { name: "Día siguiente" }).click();
  await expect(day).toHaveText("Sábado 21/11");
  await page.getByRole("button", { name: "Día anterior" }).click();
  await page.getByRole("button", { name: "Día anterior" }).click();
  // C21 era el 15/11 y se jugó el 7/12: el día con partidos anterior es el 14/11.
  await expect(day).toHaveText("Sábado 14/11");
  await page.getByRole("button", { name: "Día siguiente" }).click();

  await options.filter({ hasText: "C24" }).click();
  await page.getByRole("button", { name: "Guardar" }).click();
  await page.waitForURL("**/caja");
  await expect(page.getByText(`pagó partidos de ACEMHH C1 del 17/11 (C24) — ${EXPENSE_NOTES}`)).toBeVisible();

  // De vuelta en el formulario, el partido ya muestra lo registrado.
  await page.goto("/caja/egreso");
  await page.getByLabel("Concepto").selectOption("partidos");
  await expect(options.filter({ hasText: "C24" })).toContainText("Ya registrado: $260.000");
});

test("la API de pagos de partido: el equipo que paga juega ese partido", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  const b24 = await matchId("B24");
  const post = (data: object) => page.request.post("/api/expenses", {
    data: { amount: 260000, concept: "partidos", notes: EXPENSE_NOTES, ...data },
  });

  expect((await post({ match_id: b24, team_id: B })).status()).toBe(200);
  // Linces es el rival del club en el mismo partido, al rato: no es un duplicado.
  expect((await post({ match_id: b24, team_id: Linces })).status()).toBe(200);
  // El mismo equipo y partido otra vez, sí.
  expect((await post({ match_id: b24, team_id: Linces })).status()).toBe(409);
  // Un equipo que no juega ese partido, o sin partido, no.
  expect((await post({ match_id: b24, team_id: C2 })).status()).toBe(400);
  expect((await post({ team_id: B })).status()).toBe(400);
  // Ningún otro concepto lleva partido.
  expect((await page.request.post("/api/expenses", {
    data: { amount: 5000, concept: "seguro", notes: EXPENSE_NOTES, match_id: b24, team_id: B },
  })).status()).toBe(400);

  const { data } = await admin().from("expenses").select("team_id,matches(code)").eq("notes", EXPENSE_NOTES);
  expect((data ?? []).map((e) => `${(e.matches as unknown as { code: string }).code} ${e.team_id}`).sort())
    .toEqual([`B24 ${B}`, `B24 ${Linces}`].sort());

  // C26 es C1-C2: los dos pueden pagar.
  const c26 = await matchId("C26");
  expect((await post({ match_id: c26, team_id: C1 })).status()).toBe(200);
  expect((await post({ match_id: c26, team_id: C2 })).status()).toBe(200);
});

test("un egreso de partidos por un monto que no es un partido pregunta antes", async ({ page }) => {
  await page.clock.setFixedTime(Today);
  await page.request.post("/api/auth/dev");
  await page.goto("/caja/egreso");

  await page.getByLabel("Monto").fill("520000");
  await page.getByLabel("Concepto").selectOption("partidos");
  await page.getByTestId("match-option").filter({ hasText: "D10" }).click();
  await page.getByLabel(/Notas/).fill(EXPENSE_NOTES);

  let asked = "";
  page.once("dialog", (d) => { asked = d.message(); d.dismiss(); });
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect.poll(() => asked).toContain("registrá uno por partido");
  await expect(page).toHaveURL(/\/caja\/egreso$/);
});

test("guardar bloquea la pantalla con el loader y termina en un tilde que se va solo", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  await page.goto("/caja/egreso");
  // La respuesta tarda: se llega a ver el loader.
  await page.route("**/api/expenses", async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });

  await page.getByLabel("Monto").fill("1500");
  await page.getByLabel("Concepto").selectOption("otros");
  await page.getByLabel(/Notas/).fill(EXPENSE_NOTES);
  await page.getByRole("button", { name: "Guardar" }).click();

  const overlay = page.getByTestId("save-feedback");
  await expect(overlay).toHaveAttribute("data-phase", "saving");
  await expect(overlay).toContainText("Guardando");
  await expect(overlay).toHaveAttribute("data-phase", "ok");
  await expect(overlay).toContainText("¡Guardado!");
  await expect(overlay).toHaveCount(0, { timeout: 5000 });
});

test("si guardar falla, el loader termina en una cruz con lo que dijo el servidor", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  await page.goto("/caja/egreso");
  await page.route("**/api/expenses", (route) => route.fulfill({ status: 500, body: "Se cayó la base" }));

  await page.getByLabel("Monto").fill("1500");
  await page.getByLabel("Concepto").selectOption("otros");
  await page.getByLabel(/Notas/).fill(EXPENSE_NOTES);
  await page.getByRole("button", { name: "Guardar" }).click();

  const overlay = page.getByTestId("save-feedback");
  await expect(overlay).toHaveAttribute("data-phase", "fail");
  await expect(overlay).toContainText("No se pudo guardar");
  await expect(overlay).toContainText("Se cayó la base");
  await expect(overlay).toHaveCount(0, { timeout: 7000 });
  // El formulario sigue ahí, con el error, para corregir y reintentar.
  await expect(page).toHaveURL(/\/caja\/egreso$/);
});

test("los movimientos arrancan en agosto, pero el saldo cuenta todo", async ({ page }) => {
  const receiverId = await createReceiver();
  const s = admin();

  // A player to hang the payments on.
  await s.from("players").delete().eq("dni", "99001101");
  const { data: player } = await s.from("players").insert({
    name: "__test-caja", last_name: RECEIVER_NAME, dni: "99001101",
    categories: ["cat-b"], player_type: "player", trains: true, invitee: false,
  }).select("id").single();

  const pay = (createdAt: string, amount: number) => ({
    id: crypto.randomUUID(),
    player_id: player!.id,
    registered_by: "__test",
    registered_by_user_id: receiverId,
    concept: "session",
    slot_weekday: 4,
    slot_hour: 22,
    session: "2026-05-07 22hs",
    month: createdAt.slice(0, 7),
    amount,
    created_at: createdAt,
  });
  // One pre-caja collection and one after the cutoff.
  const { error } = await s.from("payments").insert([
    pay("2026-05-07T23:10:00Z", 500000),
    pay("2026-08-13T23:10:00Z", 30000),
  ]);
  if (error) throw new Error(JSON.stringify(error));

  await page.request.post("/api/auth/dev");
  const caja = await (await page.request.get("/api/caja")).json();

  // The balance counts both payments...
  const balance = caja.users.find((u: { id: string }) => u.id === receiverId).balance;
  expect(balance).toBe(530000);

  // ...but only the August one shows among this collector's movements. Scoped
  // by name: the club's caja carries everyone else's real history too.
  const incomes = caja.history.filter(
    (h: { kind: string; name: string }) => h.kind === "income" && h.name === RECEIVER_NAME,
  );
  expect(incomes).toHaveLength(1);
  expect(incomes[0].amount).toBe(30000);
  expect(incomes[0].at >= "2026-08-01").toBe(true);

  await s.from("payments").delete().eq("player_id", player!.id);
  await s.from("players").delete().eq("id", player!.id);
});

test("saldo inicial, balance corrido y filtro por persona", async ({ page }) => {
  const receiverId = await createReceiver();
  const s = admin();

  await s.from("players").delete().eq("dni", "99001102");
  const { data: player } = await s.from("players").insert({
    name: "__test-ledger", last_name: RECEIVER_NAME, dni: "99001102",
    categories: ["cat-b"], player_type: "player", trains: true, invitee: false,
  }).select("id").single();

  const pay = (createdAt: string, amount: number) => ({
    id: crypto.randomUUID(),
    player_id: player!.id,
    registered_by: "__test",
    registered_by_user_id: receiverId,
    concept: "session",
    slot_weekday: 4,
    slot_hour: 22,
    session: "2026-05-07 22hs",
    month: createdAt.slice(0, 7),
    amount,
    created_at: createdAt,
  });
  const { error } = await s.from("payments").insert([
    // Pre-August: folded into the opening balance.
    pay("2026-05-07T23:10:00Z", 100000),
    // One training night, split across midnight BA: a single entry of 50k.
    pay("2026-08-14T00:10:00Z", 30000),
    pay("2026-08-14T03:40:00Z", 20000),
  ]);
  if (error) throw new Error(JSON.stringify(error));

  const { error: expError } = await s.from("expenses").insert({
    amount: 20000, concept: "hora de pista", paid_by: receiverId, is_cash: true,
    created_at: "2026-08-15T14:00:00Z",
  });
  if (expError) throw new Error(JSON.stringify(expError));

  await page.request.post("/api/auth/dev");
  const caja = await (await page.request.get(`/api/caja?user=${receiverId}`)).json();

  // Opening carries the pre-cutoff collection; the ledger runs from there.
  expect(caja.opening).toBe(100000);
  expect(caja.history).toHaveLength(2);

  const [income, expense] = caja.history;
  expect(income.kind).toBe("income");
  expect(income.count).toBe(2); // both payments of that night, one entry
  expect(income.delta).toBe(50000);
  expect(income.balanceAfter).toBe(150000);

  expect(expense.kind).toBe("expense");
  expect(expense.delta).toBe(-20000);
  expect(expense.balanceAfter).toBe(130000);

  // The running balance lands exactly on the admin's caja.
  const balance = caja.users.find((u: { id: string }) => u.id === receiverId).balance;
  expect(balance).toBe(130000);

  // Another admin's caja shows none of it.
  const meScoped = await (await page.request.get(`/api/caja?user=${caja.me}`)).json();
  expect(meScoped.history.every((h: { name?: string }) => h.name !== RECEIVER_NAME)).toBe(true);

  await s.from("expenses").delete().eq("paid_by", receiverId);
  await s.from("payments").delete().eq("player_id", player!.id);
  await s.from("players").delete().eq("id", player!.id);
});

test("los cobros se discriminan por slot, y la entrega dice cuánto fue", async ({ page }) => {
  const receiverId = await createReceiver();
  const s = admin();

  await s.from("players").delete().eq("dni", "99001103");
  const { data: player } = await s.from("players").insert({
    name: "__test-slots", last_name: RECEIVER_NAME, dni: "99001103",
    categories: ["cat-b"], player_type: "player", trains: true, invitee: false,
  }).select("id").single();

  /** `hour` is the hour of the Thursday slot the money was taken at. */
  const pay = (createdAt: string, amount: number, hour: number) => ({
    id: crypto.randomUUID(),
    player_id: player!.id,
    registered_by: "__test",
    registered_by_user_id: receiverId,
    concept: "session",
    slot_weekday: 4,
    slot_hour: hour,
    session: `2026-08-13 ${hour}hs`,
    month: "2026-08",
    amount,
    created_at: createdAt,
  });
  // One night, two trainings: the 21hs takings must not be lumped in with
  // the 22hs ones just because the same person collected both.
  const { error } = await s.from("payments").insert([
    pay("2026-08-14T00:10:00Z", 30000, 21),
    pay("2026-08-14T01:10:00Z", 30000, 22),
    pay("2026-08-14T01:20:00Z", 45000, 22),
  ]);
  if (error) throw new Error(JSON.stringify(error));

  await page.request.post("/api/auth/dev");
  const me = (await (await page.request.get("/api/caja")).json()).me;

  // An accepted handoff, so it lands among the movements instead of pending.
  const { error: handoffError } = await s.from("cash_handoffs").insert({
    from_user: me,
    to_user: receiverId,
    amount: 12345,
    created_at: "2026-08-14T02:00:00Z",
    accepted_at: "2026-08-14T02:05:00Z",
  });
  if (handoffError) throw new Error(JSON.stringify(handoffError));

  await page.goto("/caja");
  await expect(page.getByText("Cajas del club")).toBeVisible();

  // One income entry per slot, each with its own takings. Named, because other
  // collectors have real entries on the same slots.
  await expect(page.getByText(`${RECEIVER_NAME} cobró 1 pago en jue 21hs`)).toBeVisible();
  await expect(page.getByText(`${RECEIVER_NAME} cobró 2 pagos en jue 22hs`)).toBeVisible();

  const caja = await (await page.request.get("/api/caja")).json();
  const incomes = caja.history.filter(
    (h: { kind: string; name: string }) => h.kind === "income" && h.name === RECEIVER_NAME,
  );
  expect(incomes.map((i: { slot: string; amount: number }) => [i.slot, i.amount]))
    .toEqual([["jue 21hs", 30000], ["jue 22hs", 75000]]);

  // Seen from the club's caja a handoff moves nothing, so the delta column
  // reads "—": the amount has to be in the text or it is nowhere.
  const handoff = page.getByText(new RegExp(`le entregó \\$12\\.345 a ${RECEIVER_NAME}`));
  await expect(handoff).toBeVisible();
  expect(caja.history.find(
    (h: { kind: string; to_name?: string }) =>
      h.kind === "handoff" && h.to_name === RECEIVER_NAME,
  ).delta).toBe(0);

  await s.from("payments").delete().eq("player_id", player!.id);
  await s.from("players").delete().eq("id", player!.id);
});

test("la pantalla lista los movimientos del más nuevo al más viejo, con las acciones arriba", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  await page.goto("/caja");
  const flows = page.getByTestId("caja-flow");
  await expect(flows.first()).toBeVisible();
  const ats = await flows.evaluateAll((els) => els.map((e) => e.getAttribute("data-at") ?? ""));
  expect(ats.length).toBeGreaterThan(1);
  expect([...ats].sort().reverse()).toEqual(ats);
  // El saldo inicial cierra la lista, no la abre.
  const opening = page.getByTestId("caja-opening");
  expect(await opening.evaluate((el, last) =>
    el.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_PRECEDING, await flows.last().elementHandle())).toBeTruthy();
  // Las acciones, entre "Cajas del club" y "Movimientos".
  const actions = page.getByTestId("caja-actions");
  const movimientos = page.getByText("Movimientos", { exact: true });
  expect(await actions.evaluate((el, other) =>
    el.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING, await movimientos.elementHandle())).toBeTruthy();
});

test("'partidos' es un concepto de egreso", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  await page.goto("/caja/egreso");
  await expect(page.locator("select option", { hasText: "partidos" })).toHaveCount(1);
});

test("el filtro por tipo separa entrenamientos, matrículas y torneo; la matrícula se lista pero no mueve caja", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  const me = await (await page.request.get("/api/me")).json() as { id: string };
  const s = admin();
  // Una matrícula al banco, registrada por el usuario de prueba.
  const { data: player } = await s.from("players")
    .insert({ name: "__test-dues", last_name: RECEIVER_NAME, dni: "99001104", categories: ["cat-b"], player_type: "player", trains: false, invitee: false })
    .select("id").single();
  const { error } = await s.from("payments").insert({
    id: crypto.randomUUID(), player_id: player!.id, registered_by: "__test",
    registered_by_user_id: me.id, concept: "membership dues", month: "2026-09", amount: 70000,
  });
  if (error) throw new Error(JSON.stringify(error));

  const before = await (await page.request.get(`/api/caja?user=${me.id}`)).json();
  const dues = await (await page.request.get(`/api/caja?user=${me.id}&kind=dues`)).json();
  expect(dues.history.length).toBeGreaterThan(0);
  expect(dues.history.every((h: { kind: string; income: string }) => h.kind === "income" && h.income === "dues")).toBe(true);
  const entry = dues.history.find((h: { amount: number }) => h.amount === 70000);
  expect(entry.is_cash).toBe(false);
  expect(entry.delta).toBe(0);
  expect(entry.slot).toBe("cuota social");
  // El saldo es el mismo con y sin filtro: el filtro elige qué mostrar.
  const balanceOf = (c: { users: { id: string; balance: number }[] }) => c.users.find((u) => u.id === me.id)!.balance;
  expect(balanceOf(dues)).toBe(balanceOf(before));

  const training = await (await page.request.get(`/api/caja?kind=training`)).json();
  expect(training.history.every((h: { income: string }) => h.income === "training")).toBe(true);
  const tournament = await (await page.request.get(`/api/caja?kind=tournament`)).json();
  expect(tournament.history.every((h: { income: string }) => h.income === "tournament")).toBe(true);

  // En pantalla: el selector, y sin saldo inicial cuando hay filtro.
  await page.goto("/caja");
  await page.getByTestId("caja-kind").selectOption("dues");
  await expect(page.getByTestId("caja-opening")).toHaveCount(0);
  await expect(page.getByTestId("caja-flow").first()).toContainText("cuota social");
  await expect(page.getByTestId("caja-flow").first()).toContainText("(banco)");
});

test("un ingreso sin jugador (colecta) entra a la caja de quien lo registra", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  const me = await (await page.request.get("/api/me")).json() as { id: string };
  const balanceOf = (c: { users: { id: string; balance: number }[] }) => c.users.find((u) => u.id === me.id)!.balance;
  const before = balanceOf(await (await page.request.get("/api/caja")).json());

  await page.goto("/caja");
  await page.getByRole("button", { name: "Registrar ingreso" }).click();
  await page.waitForURL("**/caja/ingreso");
  await page.getByTestId("income-amount").fill("25000");
  await page.getByTestId("income-concept").fill(INCOME_CONCEPT);
  await page.getByRole("button", { name: "Guardar" }).click();
  await page.waitForURL("**/caja");

  const after = await (await page.request.get("/api/caja")).json();
  expect(balanceOf(after)).toBe(before + 25000);

  const other = await (await page.request.get(`/api/caja?user=${me.id}&kind=other`)).json();
  expect(other.history.length).toBeGreaterThan(0);
  expect(other.history.every((h: { kind: string }) => h.kind === "other income")).toBe(true);
  expect(other.history.at(-1)).toMatchObject({ concept: INCOME_CONCEPT, amount: 25000, delta: 25000 });

  await page.getByTestId("caja-kind").selectOption("other");
  await expect(page.getByTestId("caja-flow").first()).toContainText(INCOME_CONCEPT);
});

test("el mismo movimiento dos veces seguidas pide confirmación antes de registrarse", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  const body = { amount: 12345, concept: INCOME_CONCEPT };

  expect((await page.request.post("/api/incomes", { data: body })).status()).toBe(200);
  const again = await page.request.post("/api/incomes", { data: body });
  expect(again.status()).toBe(409);
  expect(await again.json()).toMatchObject({ duplicate: true });
  // Another amount is another movement.
  expect((await page.request.post("/api/incomes", { data: { ...body, amount: 12346 } })).status()).toBe(200);
  // Confirmed, it goes through.
  expect((await page.request.post("/api/incomes", {
    data: { ...body, confirm_duplicate: true },
  })).status()).toBe(200);

  const expense = { amount: 4321, concept: "otros", notes: EXPENSE_NOTES };
  expect((await page.request.post("/api/expenses", { data: expense })).status()).toBe(200);
  expect((await page.request.post("/api/expenses", { data: expense })).status()).toBe(409);

  // On screen: the admin is asked, and saying no registers nothing.
  const { count: before } = await admin().from("incomes")
    .select("id", { count: "exact", head: true }).eq("concept", INCOME_CONCEPT);
  let asked = "";
  page.once("dialog", (d) => { asked = d.message(); d.dismiss(); });
  await page.goto("/caja/ingreso");
  await page.getByTestId("income-amount").fill("12345");
  await page.getByTestId("income-concept").fill(INCOME_CONCEPT);
  await page.getByRole("button", { name: "Guardar" }).click();
  await expect.poll(() => asked).toContain("se registró un ingreso igual");
  await expect(page).toHaveURL(/\/caja\/ingreso$/);
  const { count: after } = await admin().from("incomes")
    .select("id", { count: "exact", head: true }).eq("concept", INCOME_CONCEPT);
  expect(after).toBe(before);
});

test("la nota de un cobro se lee al abrir su grupo en la caja", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  const me = await (await page.request.get("/api/me")).json() as { id: string };
  const s = admin();
  const { data: player } = await s.from("players")
    .insert({ name: "__test-nota", last_name: RECEIVER_NAME, dni: "99001105", categories: ["cat-b"], player_type: "player", trains: false, invitee: false })
    .select("id").single();
  const note = "me lo transfirieron a mi cuenta";
  const { error } = await s.from("payments").insert({
    id: crypto.randomUUID(), player_id: player!.id, registered_by: "__test",
    registered_by_user_id: me.id, concept: "session", slot_weekday: 4, slot_hour: 22,
    session: "2026-08-13 22hs", month: "2026-08", amount: 15000, notes: note,
    created_at: "2026-08-14T01:00:00Z",
  });
  if (error) throw new Error(JSON.stringify(error));

  const caja = await (await page.request.get(`/api/caja?user=${me.id}&kind=training`)).json();
  const group = caja.history.find((h: { items?: { notes: string | null }[] }) =>
    h.items?.some((i) => i.notes === note));
  expect(group).toBeTruthy();
  expect(group.items.find((i: { notes: string | null }) => i.notes === note))
    .toMatchObject({ player: `${RECEIVER_NAME}, __test-nota`, concept: "session", amount: 15000 });

  await page.goto("/caja");
  await page.getByTestId("caja-scope").selectOption(me.id);
  const reloaded = page.waitForResponse((r) => r.url().includes("kind=training"));
  await page.getByTestId("caja-kind").selectOption("training");
  await reloaded;
  const line = page.getByTestId("caja-flow").filter({ has: page.getByTestId("caja-notes-badge") }).first();
  await expect(page.getByTestId("caja-breakdown")).toHaveCount(0);
  await line.click();
  await expect(page.getByTestId("caja-breakdown-note").filter({ hasText: note })).toBeVisible();
});

test("un cobro por transferencia se lista como banco y no mueve la caja de nadie", async ({ page }) => {
  await page.request.post("/api/auth/dev");
  const me = await (await page.request.get("/api/me")).json() as { id: string };
  const s = admin();
  const { data: player } = await s.from("players")
    .insert({ name: "__test-transfer", last_name: RECEIVER_NAME, dni: "99001106", categories: ["cat-b"], player_type: "player", trains: false, invitee: false })
    .select("id").single();
  const before = await (await page.request.get(`/api/caja?user=${me.id}`)).json();

  const { error } = await s.from("payments").insert({
    id: crypto.randomUUID(), player_id: player!.id, registered_by: "__test",
    registered_by_user_id: me.id, concept: "session", slot_weekday: 4, slot_hour: 22,
    session: "2026-08-13 22hs", month: "2026-08", amount: 15000, is_cash: false,
    created_at: "2026-08-14T01:00:00Z",
  });
  if (error) throw new Error(JSON.stringify(error));

  const after = await (await page.request.get(`/api/caja?user=${me.id}&kind=training`)).json();
  const entry = after.history.find((h: { items?: { player: string }[] }) =>
    h.items?.some((i) => i.player === `${RECEIVER_NAME}, __test-transfer`));
  expect(entry).toMatchObject({ is_cash: false, delta: 0, amount: 15000 });
  const balanceOf = (c: { users: { id: string; balance: number }[] }) => c.users.find((u) => u.id === me.id)!.balance;
  expect(balanceOf(after)).toBe(balanceOf(before));

  // Without saying, a training payment is still cash.
  const { data: plain } = await s.from("payments").insert({
    id: crypto.randomUUID(), player_id: player!.id, registered_by: "__test",
    registered_by_user_id: me.id, concept: "session", slot_weekday: 4, slot_hour: 22,
    session: "2026-08-20 22hs", month: "2026-08", amount: 15000,
  }).select("is_cash").single();
  expect(plain!.is_cash).toBe(true);
});
