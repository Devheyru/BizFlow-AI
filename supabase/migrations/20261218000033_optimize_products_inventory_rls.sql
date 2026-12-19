-- Forward-only migration: Optimize SELECT RLS policy evaluation on products,
-- product_costs, and inventory so PostgreSQL evaluates caller tenant permissions
-- once per query (hashed SubPlan / InitPlan) rather than once per scanned row.
--
-- Security invariants preserved identically:
--   * Derives caller strictly from auth.uid() (no caller-supplied user ID parameter)
--   * Requires active membership (status = 'active') and active organization (is_active = TRUE)
--   * Fails closed on unknown permissions (even for owner) via public.permissions check
--   * Owner receives all catalog-registered permissions; other roles use role_permissions
--   * Zero changes to INSERT/UPDATE/DELETE direct-DML denial policies or FORCE RLS

CREATE OR REPLACE FUNCTION public.get_permitted_organization_ids(p_permission text)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
  SELECT m.organization_id
  FROM public.organization_memberships m
  JOIN public.organizations o ON o.id = m.organization_id
  WHERE auth.uid() IS NOT NULL
    AND m.user_id = auth.uid()
    AND m.status = 'active'
    AND o.is_active = TRUE
    AND EXISTS (
      SELECT 1
      FROM public.permissions p
      WHERE p.id = p_permission
    )
    AND (
      m.role = 'owner'
      OR EXISTS (
        SELECT 1
        FROM public.role_permissions rp
        WHERE rp.role = m.role
          AND rp.permission_id = p_permission
      )
    );
$function$;

ALTER FUNCTION public.get_permitted_organization_ids(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_permitted_organization_ids(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_permitted_organization_ids(text) TO authenticated, service_role;

DROP POLICY IF EXISTS "Users can read products of their organizations" ON public.products;
CREATE POLICY "Users can read products of their organizations"
  ON public.products
  FOR SELECT
  TO authenticated
  USING (
    organization_id IN (
      SELECT org_id
      FROM public.get_permitted_organization_ids('products:read') AS org_id
    )
  );

DROP POLICY IF EXISTS "Users with products:read_cost can read product costs" ON public.product_costs;
CREATE POLICY "Users with products:read_cost can read product costs"
  ON public.product_costs
  FOR SELECT
  TO authenticated
  USING (
    organization_id IN (
      SELECT org_id
      FROM public.get_permitted_organization_ids('products:read_cost') AS org_id
    )
  );

DROP POLICY IF EXISTS "inventory_select_policy" ON public.inventory;
CREATE POLICY "inventory_select_policy"
  ON public.inventory
  FOR SELECT
  TO authenticated
  USING (
    organization_id IN (
      SELECT org_id
      FROM public.get_permitted_organization_ids('inventory:read') AS org_id
    )
  );
