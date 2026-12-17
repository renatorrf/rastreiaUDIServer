-- The stores policy created for partners in 0084 read `companies`, while the older
-- `companies_scoped_read` policy (0033) reads `stores`. Each policy pulled the other into a loop
-- and PostgreSQL 9.6 refused every read of companies, including the Master's own.
-- The ownership test moves into a SECURITY DEFINER function, which sees the table without row policies.
CREATE OR REPLACE FUNCTION rastreia.partner_company(requested uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM companies WHERE id=requested AND partner_id=rastreia.partner_actor())
$$;
DROP POLICY IF EXISTS stores_partner ON stores;
CREATE POLICY stores_partner ON stores USING(rastreia.partner_company(stores.company_id));
REVOKE ALL ON FUNCTION rastreia.partner_company(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rastreia.partner_company(uuid) TO rastreia_runtime;
