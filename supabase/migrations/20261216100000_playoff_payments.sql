-- Los playoffs se pagan distinto que la cuota: el partido se divide entre los
-- que fueron, el cobrador define el monto en el momento, y el que no fue no
-- debe nada. Cada pago nombra el partido que paga.

-- ---------------------------------------------------------------- matches
-- La instancia del playoff, como la publica la liga (SF1, FINAL, TERCERO...).
-- Vacía, es un partido de la fase regular.
ALTER TABLE matches ADD COLUMN stage TEXT CHECK (stage IS NULL OR stage <> '');

-- La semifinal de C2 se cargó mal como C38: es la C37, a las 22hs y contra
-- Winter C. Se corrige en el lugar, así el pago que ya la nombra la sigue.
UPDATE matches SET code = 'C37', starts_at = '22:00', away_name = 'Winter C'
WHERE code = 'C38'
  AND tournament_id = (SELECT id FROM tournaments WHERE name = 'Interclubes Clausura 2026');

-- La final de C, que la liga definió después: al mejor de tres.
INSERT INTO matches (tournament_id, category_id, code, played_on, starts_at,
  home_team_id, away_name)
SELECT t.id, '6b1f2c3a-0002-4c26-9a11-000000000003', v.code, v.played_on::date, v.starts_at::time,
  'ce14d510-b81c-4b4a-b841-8e3453e55177', 'Fantasy Devoto'
FROM (SELECT id FROM tournaments WHERE name = 'Interclubes Clausura 2026') t
CROSS JOIN (VALUES
  ('C39', '2026-12-17', '21:00'),
  ('C41', '2026-12-20', '09:00'),
  ('C42', '2026-12-22', '22:00')
) AS v(code, played_on, starts_at)
ON CONFLICT (tournament_id, code) DO NOTHING;

UPDATE matches m SET stage = v.stage
FROM (VALUES
  ('A11', 'FINAL'), ('A12', 'FINAL'), ('A13', 'FINAL'),
  ('B31', 'SF2'), ('B32', 'SF1'),
  ('B33', 'FINAL'), ('B34', 'FINAL'), ('B36', 'FINAL'),
  ('B37', 'TERCERO'),
  ('C37', 'SF1'),
  ('C39', 'FINAL'), ('C41', 'FINAL'), ('C42', 'FINAL'),
  ('D17', 'QUINTO')
) AS v(code, stage)
WHERE m.code = v.code
  AND m.tournament_id = (SELECT id FROM tournaments WHERE name = 'Interclubes Clausura 2026');

-- ---------------------------------------------------------------- payments
-- Un concepto propio y no 'tournament' con partido: las cuotas suman los
-- pagos de torneo, y un pago de playoff nunca tiene que contar como cuota.
-- Con su propio concepto, todo lo que ya existe lo ignora de entrada.
ALTER TABLE payments ADD COLUMN match_id uuid REFERENCES matches(id);
CREATE INDEX payments_match_id_idx ON payments(match_id);

ALTER TABLE payments DROP CONSTRAINT payments_concept_valid;
ALTER TABLE payments ADD CONSTRAINT payments_concept_valid
  CHECK (concept IN (
    'monthly', 'session', 'membership dues', 'debt settlement', 'half month',
    'tournament', 'tournament upfront', 'tournament playoff'
  ));

ALTER TABLE payments DROP CONSTRAINT payments_team_by_concept;
ALTER TABLE payments ADD CONSTRAINT payments_team_by_concept
  CHECK (
    (concept IN ('tournament', 'tournament upfront', 'tournament playoff') AND team_id IS NOT NULL)
    OR (concept NOT IN ('tournament', 'tournament upfront', 'tournament playoff') AND team_id IS NULL)
  );

ALTER TABLE payments DROP CONSTRAINT payments_slot_by_concept;
ALTER TABLE payments ADD CONSTRAINT payments_slot_by_concept
  CHECK (
    (concept IN ('membership dues', 'tournament', 'tournament upfront', 'tournament playoff')
      AND slot_weekday IS NULL AND slot_hour IS NULL)
    OR (concept NOT IN ('membership dues', 'tournament', 'tournament upfront', 'tournament playoff')
      AND slot_weekday IS NOT NULL AND slot_hour IS NOT NULL)
  );

ALTER TABLE payments ADD CONSTRAINT payments_match_by_concept
  CHECK ((concept = 'tournament playoff') = (match_id IS NOT NULL));

-- $0 es "fue y no trajo plata": deja marcado que debe ese partido. Sólo tiene
-- sentido en un playoff; cualquier otro pago sigue siendo de más de cero.
ALTER TABLE payments DROP CONSTRAINT payments_amount_positive;
ALTER TABLE payments ADD CONSTRAINT payments_amount_positive
  CHECK (amount > 0 OR (concept = 'tournament playoff' AND amount = 0));

-- El partido es un playoff, y lo juega el equipo del pago.
CREATE OR REPLACE FUNCTION payments_playoff_match() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.match_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM matches m
    WHERE m.id = NEW.match_id
      AND m.stage IS NOT NULL
      AND NEW.team_id IN (m.home_team_id, m.away_team_id)
  ) THEN
    RAISE EXCEPTION 'El partido % no es un playoff del equipo %', NEW.match_id, NEW.team_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER payments_playoff_match
BEFORE INSERT OR UPDATE OF match_id, team_id ON payments
FOR EACH ROW EXECUTE FUNCTION payments_playoff_match();
