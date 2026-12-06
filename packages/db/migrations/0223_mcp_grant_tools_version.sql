-- MCP tools now come from the v1 operation registry, so an app connected
-- with the same scopes can do more than it could when the person approved
-- it. A grant keeps the tools it was approved for until the person connects
-- the app again: mcp_tools_version records which set that is.
--   1: the 18 tools written by hand before the registry generated the rest
--   2: every tool its scopes cover
-- Every grant that exists now was approved for set 1. A grant approved from
-- now on gets set 2, from the column's default or, when Better Auth updates
-- an existing consent, from recordOAuthGrantApproved. Matches
-- MCP_TOOLS_VERSIONS in packages/shared. API keys don't use it.

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.oauth_consents ADD COLUMN IF NOT EXISTS mcp_tools_version smallint NOT NULL DEFAULT 1;
ALTER TABLE public.oauth_consents ALTER COLUMN mcp_tools_version SET DEFAULT 2;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'oauth_consents_mcp_tools_version_check') THEN
    ALTER TABLE public.oauth_consents ADD CONSTRAINT oauth_consents_mcp_tools_version_check CHECK (mcp_tools_version IN (1, 2));
  END IF;
END
$$;

-- The dashboard moves a grant it just approved to the current set. The
-- existing operator and partner policies keep it to grants the person
-- manages.
GRANT UPDATE (mcp_tools_version) ON public.oauth_consents TO lobbystack_app;

-- The token lookups answer with the grant's set too. The return type
-- changes, so each function is replaced, with the same access as before.
DROP FUNCTION IF EXISTS app.resolve_oauth_access_token(text);
CREATE FUNCTION app.resolve_oauth_access_token(p_token_hash text)
RETURNS TABLE (business_id uuid, grant_id text, user_id uuid, client_id text, client_name text, scopes text[], resources text[], expires_at timestamptz, mcp_tools_version smallint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT business.id, consent.id, token.user_id, token.client_id, client.name,
    ARRAY(SELECT scope FROM unnest(token.scopes) AS scope WHERE scope = ANY (consent.scopes)),
    token.resources, token.expires_at, consent.mcp_tools_version
  FROM public.oauth_access_tokens token
  JOIN public.oauth_consents consent
    ON consent.client_id = token.client_id AND consent.user_id = token.user_id AND consent.reference_id = token.reference_id
  JOIN public.oauth_clients client ON client.client_id = token.client_id
  JOIN public.businesses business ON business.id::text = token.reference_id
  JOIN public.business_memberships membership
    ON membership.business_id = business.id AND membership.user_id = token.user_id
  WHERE token.token = p_token_hash
    AND token.revoked IS NULL
    AND token.expires_at > now()
    AND COALESCE(client.disabled, false) = false
    AND business.status = 'active'
    AND business.partner_id IS NULL
    AND membership.status = 'active'
    AND membership.role IN ('business_owner', 'business_admin')
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.resolve_oauth_access_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_oauth_access_token(text) TO lobbystack_worker;

DROP FUNCTION IF EXISTS app.resolve_partner_oauth_access_token(text);
CREATE FUNCTION app.resolve_partner_oauth_access_token(p_token_hash text)
RETURNS TABLE (partner_id uuid, grant_id text, user_id uuid, partner_role text, client_id text, client_name text, scopes text[], resources text[], expires_at timestamptz, mcp_tools_version smallint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
  SELECT partner.id, consent.id, token.user_id, member.role::text, token.client_id, client.name,
    ARRAY(SELECT scope FROM unnest(token.scopes) AS scope WHERE scope = ANY (consent.scopes)),
    token.resources, token.expires_at, consent.mcp_tools_version
  FROM public.oauth_access_tokens token
  JOIN public.oauth_consents consent
    ON consent.client_id = token.client_id AND consent.user_id = token.user_id AND consent.reference_id = token.reference_id
  JOIN public.oauth_clients client ON client.client_id = token.client_id
  JOIN public.partners partner ON partner.id = app.oauth_reference_partner_id(token.reference_id)
  JOIN public.partner_members member
    ON member.partner_id = partner.id AND member.user_id = token.user_id
  WHERE token.token = p_token_hash
    AND token.revoked IS NULL
    AND token.expires_at > now()
    AND COALESCE(client.disabled, false) = false
    AND partner.status = 'active'
    AND member.status = 'active'
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION app.resolve_partner_oauth_access_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.resolve_partner_oauth_access_token(text) TO lobbystack_worker;
