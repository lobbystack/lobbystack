-- Admin and worker readiness fail while the database lacks a migration their
-- image ships, so a deployment that starts before the migrate service has run
-- keeps the previous one serving. The runtime roles can't read the migration
-- journal; this function tells them only how many of the names they pass
-- aren't recorded in it. Names the journal holds that the caller doesn't
-- pass, from a newer release, don't count.

CREATE OR REPLACE FUNCTION app.missing_schema_migrations(p_expected text[])
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT count(DISTINCT expected.name)::integer
  FROM unnest(p_expected) AS expected(name)
  WHERE NOT EXISTS (
    SELECT 1 FROM public.__lobbystack_migrations applied WHERE applied.name = expected.name
  )
$$;
REVOKE ALL ON FUNCTION app.missing_schema_migrations(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.missing_schema_migrations(text[]) TO lobbystack_app, lobbystack_worker;
