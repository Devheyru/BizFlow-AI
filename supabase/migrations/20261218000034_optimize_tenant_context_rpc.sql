-- Forward-only migration: Single-roundtrip SECURITY INVOKER RPC to resolve
-- active tenant context (active organizations, target organization, active
-- membership, and authoritative role/catalog permissions) cleanly under the
-- caller's authenticated RLS session.

CREATE OR REPLACE FUNCTION public.get_tenant_context_payload(p_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_active_orgs jsonb;
  v_org jsonb;
  v_mem jsonb;
  v_role public.app_role;
  v_perms jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('status', 'unauthenticated');
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', o.id,
        'name', o.name,
        'slug', o.slug,
        'businessType', o.business_type,
        'country', o.country,
        'currency', o.currency,
        'timezone', o.timezone,
        'isActive', o.is_active,
        'role', m.role
      )
      ORDER BY m.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_active_orgs
  FROM public.organization_memberships m
  JOIN public.organizations o ON o.id = m.organization_id
  WHERE m.user_id = v_uid
    AND m.status = 'active'
    AND o.is_active = TRUE;

  IF jsonb_array_length(v_active_orgs) = 0 THEN
    RETURN jsonb_build_object('status', 'no_organizations');
  END IF;

  SELECT to_jsonb(o)
  INTO v_org
  FROM public.organizations o
  WHERE o.slug = p_slug
    AND o.is_active = TRUE
  LIMIT 1;

  IF v_org IS NULL THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  SELECT to_jsonb(m), m.role
  INTO v_mem, v_role
  FROM public.organization_memberships m
  WHERE m.organization_id = (v_org->>'id')::uuid
    AND m.user_id = v_uid
    AND m.status = 'active'
  LIMIT 1;

  IF v_mem IS NULL THEN
    RETURN jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_role = 'owner'::public.app_role THEN
    SELECT coalesce(jsonb_agg(p.id), '[]'::jsonb)
    INTO v_perms
    FROM public.permissions p;
  ELSE
    SELECT coalesce(jsonb_agg(rp.permission_id), '[]'::jsonb)
    INTO v_perms
    FROM public.role_permissions rp
    WHERE rp.role = v_role;
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'active_organizations', v_active_orgs,
    'organization', v_org,
    'membership', v_mem,
    'permissions', v_perms
  );
END;
$function$;

ALTER FUNCTION public.get_tenant_context_payload(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_tenant_context_payload(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_tenant_context_payload(text) TO authenticated, service_role;
