-- Clausura 2026: correcciones a la agenda de C.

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
