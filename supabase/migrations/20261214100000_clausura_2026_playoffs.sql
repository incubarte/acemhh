-- Clausura 2026: el cierre de la fase regular y los playoffs, como los publicó
-- la liga. La agenda no guarda la instancia; queda anotada al lado.
WITH t AS (
  SELECT id FROM tournaments WHERE name = 'Interclubes Clausura 2026'
), cat(letter, id) AS (VALUES
  ('A', '6b1f2c3a-0002-4c26-9a11-000000000001'),
  ('B', '6b1f2c3a-0002-4c26-9a11-000000000002'),
  ('C', '6b1f2c3a-0002-4c26-9a11-000000000003'),
  ('D', '6b1f2c3a-0002-4c26-9a11-000000000004')
)
INSERT INTO matches (tournament_id, category_id, code, played_on, starts_at,
  home_team_id, home_name, away_team_id, away_name)
SELECT t.id, cat.id::uuid, v.code, v.played_on::date, v.starts_at::time,
  v.home_team_id::uuid, v.home_name, v.away_team_id::uuid, v.away_name
FROM t
CROSS JOIN (VALUES
  -- A: final al mejor de tres.
  ('A11', 'A', '2026-11-27', '20:00', '550ecc8e-0684-4c36-8bc1-61cc87528d1a', NULL, NULL, 'Cahhl A'),
  ('A12', 'A', '2026-12-04', '20:00', '550ecc8e-0684-4c36-8bc1-61cc87528d1a', NULL, NULL, 'Cahhl A'),
  ('A13', 'A', '2026-12-18', '20:00', '550ecc8e-0684-4c36-8bc1-61cc87528d1a', NULL, NULL, 'Cahhl A'),
  -- B: semifinales, final al mejor de tres y tercer puesto.
  ('B31', 'B', '2026-12-03', '21:00', 'f3be9f9f-b7e3-4a30-8246-1dbce85817cd', NULL, NULL, 'Fantasy B'),
  ('B32', 'B', '2026-12-05', '20:00', 'a7c56b35-6caa-4edb-ba61-0ad320c2bd70', NULL, NULL, 'Winter B'),
  ('B33', 'B', '2026-12-08', '21:00', 'f3be9f9f-b7e3-4a30-8246-1dbce85817cd', NULL, NULL, 'Winter B'),
  ('B34', 'B', '2026-12-11', '20:00', 'f3be9f9f-b7e3-4a30-8246-1dbce85817cd', NULL, NULL, 'Winter B'),
  ('B36', 'B', '2026-12-19', '20:00', 'f3be9f9f-b7e3-4a30-8246-1dbce85817cd', NULL, NULL, 'Winter B'),
  ('B37', 'B', '2026-12-22', '21:00', 'a7c56b35-6caa-4edb-ba61-0ad320c2bd70', NULL, NULL, 'Fantasy B'),
  -- C: semifinal.
  ('C38', 'C', '2026-12-15', '23:00', 'ce14d510-b81c-4b4a-b841-8e3453e55177', NULL, NULL, 'Hazard White'),
  -- D: quinto puesto.
  ('D17', 'D', '2026-12-10', '23:00', 'a819a1aa-3c6b-4e55-af52-67865214790e', NULL, NULL, 'Fantasy Arenales')
) AS v(code, letter, played_on, starts_at, home_team_id, home_name, away_team_id, away_name)
JOIN cat ON cat.letter = v.letter
ON CONFLICT (tournament_id, code) DO NOTHING;

-- C21 no se jugó el 15/11: se jugó el 7/12 a la mañana.
UPDATE matches SET played_on = '2026-12-07'
WHERE code = 'C21'
  AND tournament_id = (SELECT id FROM tournaments WHERE name = 'Interclubes Clausura 2026');
