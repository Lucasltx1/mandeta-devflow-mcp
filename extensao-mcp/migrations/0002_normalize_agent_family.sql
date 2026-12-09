-- Families are stored in canonical form (trimmed, lower-case) so the same-family
-- check made when a route is written can use plain equality. POST /agents now
-- writes that form; this brings rows registered before it into line. SQLite only
-- lower-cases ASCII, which covers the families in use (claude, codex, ...).
UPDATE agents
SET family = lower(trim(family, ' ' || char(9, 10, 11, 12, 13)))
WHERE family != lower(trim(family, ' ' || char(9, 10, 11, 12, 13)));
