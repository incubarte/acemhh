"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import ProtectedPage from "../components/ProtectedPage";
import { usePageTitle } from "../components/PageTitleContext";
import type { CajaUser, FlowEntry, PendingHandoff } from "../api/caja/route";
import type { IncomeItem } from "@/lib/cashflow";
import { Card, formatArs, formatWhen } from "./ui";

type CajaData = {
  me: string;
  scope: string | null;
  users: CajaUser[];
  pending: PendingHandoff[];
  opening: number;
  openingCount: number;
  history: FlowEntry[];
};

/** Signed amount, or a dash when the movement does not touch this caja
 * (a bank-paid expense, or a handoff seen from the club's side). */
function deltaLabel(delta: number) {
  if (delta === 0) return "—";
  return `${delta > 0 ? "+" : "-"}${formatArs(Math.abs(delta))}`;
}

/** What each payment was for, as the breakdown names it. */
const ConceptLabel: Record<string, string> = {
  session: "sesión",
  monthly: "mes",
  "half month": "medio mes",
  "debt settlement": "deuda",
  "membership dues": "matrícula",
  tournament: "torneo",
  "tournament upfront": "torneo anticipado",
  "tournament playoff": "playoff",
};

/** The payments behind a grouped entry, each with its note: at the arqueo,
 * "me lo transfirieron" is what explains the caja not matching the bills. */
function IncomeBreakdown({ items }: { items: IncomeItem[] }) {
  return (
    <div data-testid="caja-breakdown" style={{
      padding: "4px 0 8px 26px",
      borderBottom: "1px solid rgba(255,255,255,0.07)",
      fontSize: "0.85rem",
    }}>
      {items.map((i) => (
        <div key={i.id} data-testid="caja-breakdown-item" style={{ padding: "4px 0" }}>
          <div style={{ display: "flex", gap: 8 }}>
            <span style={{ flex: 1 }}>
              {i.player}
              <span style={{ opacity: 0.55 }}> · {ConceptLabel[i.concept] ?? i.concept}</span>
            </span>
            <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatArs(i.amount)}</span>
          </div>
          {i.notes && (
            <div data-testid="caja-breakdown-note" style={{ opacity: 0.75, fontStyle: "italic" }}>
              📝 {i.notes}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function FlowLine({ entry }: { entry: FlowEntry }) {
  const [open, setOpen] = useState(false);
  const expandable = entry.kind === "income";
  const row = (icon: string, text: React.ReactNode) => (
    <div
      data-testid="caja-flow"
      data-at={entry.at}
      onClick={expandable ? () => setOpen((o) => !o) : undefined}
      style={{
        display: "flex",
        alignItems: "baseline",
        gap: 8,
        padding: "8px 0",
        borderBottom: expandable && open ? "none" : "1px solid rgba(255,255,255,0.07)",
        cursor: expandable ? "pointer" : undefined,
      }}
    >
      <span>{icon}</span>
      <span style={{ flex: 1 }}>
        {text}
        <span style={{ display: "block", fontSize: "0.75rem", opacity: 0.5 }}>
          {formatWhen(entry.at)}
        </span>
      </span>
      <span style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
        <span style={{ fontWeight: 600 }}>{deltaLabel(entry.delta)}</span>
        <span style={{ display: "block", fontSize: "0.75rem", opacity: 0.5 }}>
          {formatArs(entry.balanceAfter)}
        </span>
      </span>
    </div>
  );

  if (entry.kind === "income") {
    const notes = entry.items.filter((i) => i.notes).length;
    return (
      <>
        {row(
          "💵",
          <>
            {entry.name} cobró {entry.count === 1 ? "1 pago" : `${entry.count} pagos`}
            {" "}en <strong>{entry.slot}</strong>
            {entry.is_cash ? "" : " (banco)"}
            {notes > 0 && (
              <span data-testid="caja-notes-badge" style={{ marginLeft: 6, opacity: 0.8 }}>
                📝{notes > 1 ? ` ${notes}` : ""}
              </span>
            )}
            <span style={{ marginLeft: 6, opacity: 0.45, fontSize: "0.8rem" }}>
              {open ? "▾" : "▸"}
            </span>
          </>,
        )}
        {open && <IncomeBreakdown items={entry.items} />}
      </>
    );
  }
  if (entry.kind === "other income") {
    return row(
      "💰",
      <>
        {entry.name} recibió <strong>{entry.concept}</strong>
        {entry.notes ? ` — ${entry.notes}` : ""}
      </>,
    );
  }
  if (entry.kind === "expense") {
    return row(
      "📤",
      <>
        {entry.name} pagó {entry.concept}
        {entry.team ? ` de ${entry.team}` : ""}
        {entry.match_date ? ` del ${Number(entry.match_date.slice(8))}/${Number(entry.match_date.slice(5, 7))}` : ""}
        {entry.match_code ? ` (${entry.match_code})` : ""}
        {entry.notes ? ` — ${entry.notes}` : ""}
        {entry.is_cash ? "" : " (banco)"}
      </>,
    );
  }
  // The amount is spelled out because the delta column cannot show it: seen
  // from the club's caja a handoff moves nothing, so that column reads "—".
  return row(
    "🔁",
    <>
      {entry.from_name} le entregó <strong>{formatArs(entry.amount)}</strong>
      {" "}a {entry.to_name}
    </>,
  );
}

function CajaContent() {
  usePageTitle("Caja");

  const [data, setData] = useState<CajaData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // "" = the club's caja; otherwise a single admin's.
  const [scope, setScope] = useState("");
  // "" = every movement; otherwise one kind of income.
  const [kind, setKind] = useState("");

  const reload = useCallback(async () => {
    const q = new URLSearchParams();
    if (scope) q.set("user", scope);
    if (kind) q.set("kind", kind);
    const qs = q.toString();
    const res = await fetch(`/api/caja${qs ? `?${qs}` : ""}`);
    if (!res.ok) {
      setErr(await res.text());
      return;
    }
    setErr(null);
    setData((await res.json()) as CajaData);
  }, [scope, kind]);

  useEffect(() => {
    reload();
  }, [reload]);

  const accept = async (id: string) => {
    setBusy(true);
    setErr(null);
    const res = await fetch("/api/handoffs/accept", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    setBusy(false);
    if (!res.ok) {
      setErr(await res.text());
      return;
    }
    await reload();
  };

  if (!data) {
    return err
      ? <p style={{ color: "crimson", marginTop: 16 }}>{err}</p>
      : <p style={{ marginTop: 16 }}>Cargando...</p>;
  }

  const holders = data.users.filter((u) => u.balance !== 0);

  return (
    <div style={{ paddingBottom: 40 }}>
      <Card title="Cajas del club">
        {holders.length === 0
          ? <p style={{ margin: 0, opacity: 0.7 }}>Nadie tiene plata del club.</p>
          : holders.map((u) => (
            <div key={u.id} style={{
              display: "flex",
              justifyContent: "space-between",
              padding: "6px 0",
            }}>
              <span>{u.name}{u.id === data.me ? " (yo)" : ""}</span>
              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>
                {formatArs(u.balance)}
              </span>
            </div>
          ))}
      </Card>

      {/* Las acciones van arriba: se llega acá para registrar algo, y el
          historial de abajo es largo. */}
      <div data-testid="caja-actions" style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 16 }}>
        <Link href="/caja/ingreso" style={{ textDecoration: "none" }}>
          <button className="btnPrimary" style={{ width: "100%" }}>💰 Registrar ingreso</button>
        </Link>
        <Link href="/caja/egreso" style={{ textDecoration: "none" }}>
          <button className="btnPrimary" style={{ width: "100%" }}>📤 Registrar egreso</button>
        </Link>
        <Link href="/caja/handoff" style={{ textDecoration: "none" }}>
          <button className="btnPrimary" style={{ width: "100%" }}>🔁 Entregar caja</button>
        </Link>
      </div>

      {data.pending.length > 0 && (
        <Card title="Entregas pendientes de confirmación">
          {data.pending.map((h) => (
            <div key={h.id} style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "6px 0",
            }}>
              <span style={{ flex: 1 }}>
                {h.from_name} → {h.to_user === data.me ? "vos" : h.to_name}:{" "}
                <strong>{formatArs(h.amount)}</strong>
              </span>
              {h.to_user === data.me
                ? (
                  <button className="btnPrimary" disabled={busy} onClick={() => accept(h.id)}>
                    Confirmar
                  </button>
                )
                : <span style={{ opacity: 0.6, fontSize: "0.85rem" }}>pendiente</span>}
            </div>
          ))}
        </Card>
      )}

      <Card title="Movimientos">
        <select
          data-testid="caja-scope"
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          style={{ width: "100%", marginBottom: 10 }}
        >
          <option value="">Caja del club (todos)</option>
          {data.users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}{u.id === data.me ? " (yo)" : ""}
            </option>
          ))}
        </select>
        <select
          data-testid="caja-kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          style={{ width: "100%", marginBottom: 10 }}
        >
          <option value="">Todos los movimientos</option>
          <option value="training">Cobros de entrenamiento</option>
          <option value="dues">Matrículas anuales</option>
          <option value="tournament">Cobros de torneo</option>
          <option value="other">Otros ingresos</option>
        </select>

        {/* Newest first: what just happened is what one comes to check. The
            running balance still reads top-down as the caja right after each
            movement, ending in what it opened with. */}
        {[...data.history].reverse().map((e, i) => (
          // Keyed by the movement, not its position: an opened breakdown
          // stays with its entry when the list reloads.
          <FlowLine key={`${e.kind}|${e.at}|${i}`} entry={e} />
        ))}

        {/* The ledger opened with what was already in the caja: everything
            before August, which the movements list does not itemize. With a
            kind filter on, the list is not a ledger and the row has no place. */}
        {!kind && <div
          data-testid="caja-opening"
          style={{
            display: "flex",
            alignItems: "baseline",
            gap: 8,
            padding: "8px 0",
          }}
        >
          <span>🏦</span>
          <span style={{ flex: 1 }}>
            Saldo inicial
            <span style={{ display: "block", fontSize: "0.75rem", opacity: 0.5 }}>
              {data.openingCount === 0
                ? "sin movimientos anteriores"
                : data.openingCount === 1
                ? "1 movimiento anterior"
                : `${data.openingCount} movimientos anteriores`}
            </span>
          </span>
          <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600 }}>
            {formatArs(data.opening)}
          </span>
        </div>}

        {data.history.length === 0 && (
          <p style={{ margin: "8px 0 0", opacity: 0.7 }}>Sin movimientos desde agosto.</p>
        )}
      </Card>

      {err ? <p style={{ color: "crimson", marginTop: 12 }}>{err}</p> : null}
    </div>
  );
}

export default function CajaPage() {
  return (
    <ProtectedPage requiredPage="/caja">
      <CajaContent />
    </ProtectedPage>
  );
}
