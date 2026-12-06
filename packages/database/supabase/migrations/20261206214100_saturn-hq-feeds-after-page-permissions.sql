-- Saturn fork: restore Carbon's read contract for HQ's FEEDS canvas and its CRM's
-- customer picker after upstream's page-level permissions
-- (20261111050000_page-permissions.sql).
--
-- That migration drops EVERY policy on each table it touches and creates Carbon's
-- own again, which removes the fork's hq_api_feed / hq_api_feed_only policies on
-- all six feed tables (20261019070224_saturn-hq-feeds.sql) and on customer
-- (20261111100000_saturn-hq-crm-customers.sql). On a database that already ran the
-- customer migration, upstream's sorts before it but runs after it, so only a
-- block that runs later restores customer's contract. Its new SELECT policies
-- also call a new helper, get_companies_with_module_view(text[], text[]); Carbon's
-- SELECT policies apply TO PUBLIC, so Postgres evaluates them for hq_api too and a
-- feed query fails unless hq_api may EXECUTE every helper they call.
--
-- This block is the original contract again, with one change: instead of naming
-- three helpers, hq_api gets EXECUTE on exactly the functions that Carbon's PUBLIC
-- SELECT policies on these seven tables depend on (pg_depend), so a later upstream
-- policy rewrite cannot silently break the feeds the same way. Each such function
-- must be STABLE or IMMUTABLE, or be named in the reviewed list below; the block
-- refuses to finish otherwise. Reviewed: get_company_groups_for_employee() (the
-- company SELECT policy's helper) is declared VOLATILE only by omission: it and
-- the get_company_id_from_api_key() it calls as definer only read, down to the
-- STABLE util.request_api_key(). hq_api sends
-- no JWT claims, so those helpers return no company, and the restrictive
-- hq_api_feed_only policy keeps their answer irrelevant to what hq_api sees.
--
-- Guarded exactly as the original: it runs only where HQ's roles and authz
-- functions exist (HQ's shared database). Carbon's own local and CI stacks have
-- none of them and migrate as before. Idempotent. HQ's deploy/data/tenants.sql
-- carries the contract for databases where those roles appear later; keep it in
-- step with this block.

DO $hq_feeds$
DECLARE
  feed RECORD;
  helper RECORD;
  test TEXT;
  money TEXT;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'hq_api')
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'hq_owner')
    OR pg_catalog.to_regprocedure('authz.current_subject()') IS NULL
    OR pg_catalog.to_regprocedure('authz.scope(text,text,text)') IS NULL
    OR pg_catalog.to_regprocedure('authz.covers(text[],text)') IS NULL
    OR pg_catalog.to_regclass('public."salesOrder"') IS NULL
    OR pg_catalog.to_regclass('public."salesOrderLine"') IS NULL
    OR pg_catalog.to_regclass('public."purchaseOrder"') IS NULL
    OR pg_catalog.to_regclass('public."purchaseOrderLine"') IS NULL
    OR pg_catalog.to_regclass('public.job') IS NULL
    OR pg_catalog.to_regclass('public.company') IS NULL
    OR pg_catalog.to_regclass('public.customer') IS NULL
  THEN
    RETURN;
  END IF;

  GRANT USAGE ON SCHEMA public TO hq_owner, hq_api;

  -- Every function Carbon's own PUBLIC SELECT (or ALL) policies on the seven tables
  -- call. Read-only helpers only.
  FOR helper IN
    SELECT DISTINCT pr.oid::pg_catalog.regprocedure AS fn, pr.provolatile AS volatility
      FROM pg_catalog.pg_policy AS p
      JOIN pg_catalog.pg_depend AS d
        ON d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass
       AND d.objid = p.oid
       AND d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
      JOIN pg_catalog.pg_proc AS pr ON pr.oid = d.refobjid
      JOIN pg_catalog.pg_namespace AS n ON n.oid = pr.pronamespace
     WHERE p.polrelid IN (
             'public."salesOrder"'::pg_catalog.regclass,
             'public."salesOrderLine"'::pg_catalog.regclass,
             'public."purchaseOrder"'::pg_catalog.regclass,
             'public."purchaseOrderLine"'::pg_catalog.regclass,
             'public.job'::pg_catalog.regclass,
             'public.company'::pg_catalog.regclass,
             'public.customer'::pg_catalog.regclass)
       AND p.polcmd IN ('r', '*')
       AND 0::pg_catalog.oid = ANY (p.polroles)
       AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'authz')
  LOOP
    IF helper.volatility = 'v'
      AND helper.fn <> 'public.get_company_groups_for_employee()'::pg_catalog.regprocedure
    THEN
      RAISE EXCEPTION 'hq_api would need EXECUTE on volatile function %; review it', helper.fn;
    END IF;
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO hq_api', helper.fn);
  END LOOP;

  FOR feed IN
    SELECT * FROM (VALUES
      ('salesOrder',
       ARRAY['id', 'companyId', 'salesOrderId', 'status'],
       'companyId', ARRAY['sales', 'inventory', 'invoicing']),
      ('salesOrderLine',
       ARRAY['salesOrderId', 'companyId', 'promisedDate'],
       'companyId', ARRAY['sales']),
      ('purchaseOrder',
       ARRAY['id', 'companyId', 'purchaseOrderId', 'status'],
       'companyId', ARRAY['purchasing', 'inventory', 'invoicing']),
      ('purchaseOrderLine',
       ARRAY['purchaseOrderId', 'companyId', 'promisedDate', 'requiredDate'],
       'companyId', ARRAY['purchasing']),
      ('job',
       ARRAY['companyId', 'jobId', 'status', 'dueDate'],
       'companyId', ARRAY['production']),
      ('company',
       ARRAY['id', 'name'],
       'id', ARRAY['sales', 'purchasing', 'inventory', 'invoicing', 'production']),
      -- HQ's CRM: the columns and the rule of 20261111100000_saturn-hq-crm-customers.sql.
      ('customer',
       ARRAY['id', 'companyId', 'name'],
       'companyId', ARRAY['sales'])
    ) AS t (name, columns, company_column, modules)
  LOOP
    -- Exactly these columns: REVOKE ALL on a table also revokes its column grants.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM hq_api', feed.name);
    EXECUTE pg_catalog.format(
      'GRANT SELECT (%s) ON TABLE public.%I TO hq_api',
      (SELECT pg_catalog.string_agg(pg_catalog.format('%I', c), ', ' ORDER BY o)
         FROM pg_catalog.unnest(feed.columns) WITH ORDINALITY AS x (c, o)),
      feed.name);

    -- view on carbon:module.<module>:<companyId>, for any of the table's modules.
    test := (
      SELECT pg_catalog.string_agg(pg_catalog.format(
               'authz.covers((SELECT authz.scope(authz.current_subject(), %L, %L)), %L || %I)',
               'view', 'carbon:', 'carbon:module.' || m || ':', feed.company_column),
             ' OR ' ORDER BY o)
        FROM pg_catalog.unnest(feed.modules) WITH ORDINALITY AS x (m, o));
    EXECUTE pg_catalog.format('DROP POLICY IF EXISTS hq_api_feed ON public.%I', feed.name);
    EXECUTE pg_catalog.format(
      'CREATE POLICY hq_api_feed ON public.%I AS PERMISSIVE FOR SELECT TO hq_api USING (%s)',
      feed.name, test);
    EXECUTE pg_catalog.format('DROP POLICY IF EXISTS hq_api_feed_only ON public.%I', feed.name);
    EXECUTE pg_catalog.format(
      'CREATE POLICY hq_api_feed_only ON public.%I AS RESTRICTIVE FOR SELECT TO hq_api'
      ' USING (%s)',
      feed.name, test);
  END LOOP;

  -- No money, ever: no column hq_api can read in public may be named like one.
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I', c.relname, a.attname), ', ')
    INTO money
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_catalog.pg_attribute AS a
      ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
   WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
     AND a.attname ~* '(price|cost|rate|total|currency|tax|amount)'
     AND pg_catalog.has_column_privilege('hq_api', c.oid, a.attnum, 'SELECT');
  IF money IS NOT NULL THEN
    RAISE EXCEPTION 'hq_api must not read a money column: %', money;
  END IF;
END
$hq_feeds$;
