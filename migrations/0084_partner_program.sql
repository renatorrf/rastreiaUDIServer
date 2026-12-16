SET LOCAL search_path=rastreia,public;

-- Commercial partners: they provision new clients and earn commissions on paid invoices
-- plus a one-off setup amount agreed on each sale.
CREATE TABLE partners (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK(length(name) BETWEEN 2 AND 160),
 email citext NOT NULL UNIQUE,
 password_hash text NOT NULL,
 commission_rate numeric(5,4) NOT NULL CHECK(commission_rate>=0 AND commission_rate<=1),
 status text NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE','BLOCKED')),
 notes text NOT NULL DEFAULT '',
 created_by uuid NOT NULL REFERENCES platform_admins(id),
 version integer NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER partners_touch BEFORE UPDATE ON partners FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();
ALTER TABLE partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE partners FORCE ROW LEVEL SECURITY;
CREATE POLICY partners_master ON partners USING(is_master()) WITH CHECK(is_master());
GRANT SELECT,INSERT,UPDATE ON partners TO rastreia_runtime;

ALTER TABLE companies ADD COLUMN partner_id uuid REFERENCES partners(id);
CREATE INDEX companies_partner_idx ON companies(partner_id);

CREATE TABLE partner_commissions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 partner_id uuid NOT NULL REFERENCES partners(id),
 company_id uuid NOT NULL REFERENCES companies(id),
 invoice_id uuid REFERENCES invoices(id),
 kind text NOT NULL CHECK(kind IN ('MONTHLY','SETUP')),
 base_cents bigint NOT NULL CHECK(base_cents>=0),
 rate numeric(5,4) NOT NULL CHECK(rate>=0 AND rate<=1),
 amount_cents bigint NOT NULL CHECK(amount_cents>=0),
 status text NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','PAID')),
 settlement_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((kind='MONTHLY')=(invoice_id IS NOT NULL))
);
CREATE UNIQUE INDEX partner_commissions_invoice_idx ON partner_commissions(invoice_id) WHERE kind='MONTHLY';
CREATE UNIQUE INDEX partner_commissions_setup_idx ON partner_commissions(company_id) WHERE kind='SETUP';
CREATE INDEX partner_commissions_open_idx ON partner_commissions(partner_id,status) WHERE status='PENDING';
CREATE TRIGGER partner_commissions_touch BEFORE UPDATE ON partner_commissions FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();
ALTER TABLE partner_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_commissions FORCE ROW LEVEL SECURITY;
CREATE POLICY partner_commissions_master ON partner_commissions USING(is_master()) WITH CHECK(is_master());
GRANT SELECT,INSERT,UPDATE ON partner_commissions TO rastreia_runtime;

CREATE TABLE partner_settlements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 partner_id uuid NOT NULL REFERENCES partners(id),
 total_cents bigint NOT NULL CHECK(total_cents>0),
 reference text NOT NULL DEFAULT '',
 reason text NOT NULL,
 created_by uuid NOT NULL REFERENCES platform_admins(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE partner_settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_settlements FORCE ROW LEVEL SECURITY;
CREATE POLICY partner_settlements_master ON partner_settlements USING(is_master()) WITH CHECK(is_master());
GRANT SELECT,INSERT ON partner_settlements TO rastreia_runtime;

-- Partner behind the current request. Set only by the server after an active partner token.
CREATE OR REPLACE FUNCTION rastreia.partner_actor()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT p.id FROM partners p
 WHERE p.id=nullif(current_setting('app.partner_id',true),'')::uuid AND p.status='ACTIVE'
$$;
CREATE OR REPLACE FUNCTION rastreia.resolve_partner_email(requested_email text)
RETURNS TABLE (id uuid, name text, email citext, password_hash text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = rastreia, public, pg_temp AS $$
 SELECT partner.id, partner.name, partner.email, partner.password_hash, partner.status
 FROM partners partner WHERE partner.email = requested_email::citext LIMIT 1
$$;

-- A partner signs in through the Master portal. Sessions, idempotency keys and audit rows
-- pointed only at platform_admins; each one now records the partner instead.
ALTER TABLE platform_refresh_sessions ALTER COLUMN platform_admin_id DROP NOT NULL;
ALTER TABLE platform_refresh_sessions ADD COLUMN partner_id uuid REFERENCES partners(id) ON DELETE CASCADE;
ALTER TABLE platform_refresh_sessions ADD CONSTRAINT platform_refresh_sessions_actor_check
 CHECK((platform_admin_id IS NOT NULL)<>(partner_id IS NOT NULL));
DROP POLICY platform_refresh_sessions_self ON platform_refresh_sessions;
CREATE POLICY platform_refresh_sessions_self ON platform_refresh_sessions
 USING (platform_admin_id = rastreia.current_platform_admin_id() OR partner_id = rastreia.partner_actor())
 WITH CHECK (platform_admin_id = rastreia.current_platform_admin_id() OR partner_id = rastreia.partner_actor());

ALTER TABLE platform_idempotency_keys ALTER COLUMN platform_admin_id DROP NOT NULL;
ALTER TABLE platform_idempotency_keys ADD COLUMN partner_id uuid REFERENCES partners(id) ON DELETE CASCADE;
ALTER TABLE platform_idempotency_keys ADD CONSTRAINT platform_idempotency_actor_check
 CHECK((platform_admin_id IS NOT NULL)<>(partner_id IS NOT NULL));
-- One actor column keeps "one key per actor" exact; a plain pair of nullable columns would never conflict.
-- The original UNIQUE is dropped through its index: PostgreSQL truncates the generated constraint name past 63 characters.
DO $$ DECLARE index_name text; BEGIN
 SELECT indexname INTO index_name FROM pg_indexes
 WHERE schemaname='rastreia' AND tablename='platform_idempotency_keys'
  AND indexdef LIKE 'CREATE UNIQUE INDEX%' AND indexdef LIKE '%(platform_admin_id, idempotency_key, operation)%';
 IF index_name IS NULL THEN RAISE EXCEPTION 'platform_idempotency unique index not found'; END IF;
 EXECUTE format('ALTER TABLE rastreia.platform_idempotency_keys DROP CONSTRAINT %I',index_name);
END $$;
CREATE UNIQUE INDEX platform_idempotency_actor_idx ON platform_idempotency_keys
 (coalesce(platform_admin_id,partner_id),idempotency_key,operation);
DROP POLICY platform_idempotency_self ON platform_idempotency_keys;
CREATE POLICY platform_idempotency_self ON platform_idempotency_keys
 USING (platform_admin_id = rastreia.current_platform_admin_id() OR partner_id = rastreia.partner_actor())
 WITH CHECK (platform_admin_id = rastreia.current_platform_admin_id() OR partner_id = rastreia.partner_actor());

ALTER TABLE platform_audit_logs ADD COLUMN actor_partner_id uuid REFERENCES partners(id);
DROP POLICY platform_audit_logs_authenticated ON platform_audit_logs;
CREATE POLICY platform_audit_logs_authenticated ON platform_audit_logs
 USING (rastreia.current_platform_admin_id() IS NOT NULL OR rastreia.partner_actor() IS NOT NULL)
 WITH CHECK (actor_platform_admin_id = rastreia.current_platform_admin_id() OR actor_partner_id = rastreia.partner_actor());

-- What a partner may write while provisioning a client: its own companies and their units,
-- the group they belong to, and the manager account invited to them.
CREATE POLICY partners_self_read ON partners FOR SELECT USING(id=rastreia.partner_actor());
CREATE POLICY tenants_partner ON tenants USING(rastreia.partner_actor() IS NOT NULL) WITH CHECK(rastreia.partner_actor() IS NOT NULL);
CREATE POLICY companies_partner ON companies
 USING(partner_id IS NOT NULL AND partner_id=rastreia.partner_actor())
 WITH CHECK(partner_id IS NOT NULL AND partner_id=rastreia.partner_actor());
CREATE POLICY stores_partner ON stores USING(EXISTS(
 SELECT 1 FROM companies c WHERE c.id=stores.company_id AND c.partner_id=rastreia.partner_actor()));
CREATE POLICY billing_profiles_partner_insert ON billing_profiles FOR INSERT WITH CHECK(EXISTS(
 SELECT 1 FROM stores s JOIN companies c ON c.id=s.company_id
  WHERE s.id=billing_profiles.store_id AND s.tenant_id=billing_profiles.tenant_id AND c.partner_id=rastreia.partner_actor()));
CREATE POLICY billing_profiles_partner_read ON billing_profiles FOR SELECT USING(EXISTS(
 SELECT 1 FROM stores s JOIN companies c ON c.id=s.company_id
  WHERE s.id=billing_profiles.store_id AND s.tenant_id=billing_profiles.tenant_id AND c.partner_id=rastreia.partner_actor()));
CREATE POLICY users_partner ON users USING(rastreia.partner_actor() IS NOT NULL) WITH CHECK(rastreia.partner_actor() IS NOT NULL);
CREATE POLICY tenant_users_partner ON tenant_users USING(rastreia.partner_actor() IS NOT NULL) WITH CHECK(rastreia.partner_actor() IS NOT NULL);
CREATE POLICY scopes_partner ON user_access_scopes USING(rastreia.partner_actor() IS NOT NULL) WITH CHECK(rastreia.partner_actor() IS NOT NULL);
CREATE POLICY identity_actions_partner_insert ON identity_actions FOR INSERT WITH CHECK(rastreia.partner_actor() IS NOT NULL);
CREATE POLICY email_jobs_partner_insert ON email_jobs FOR INSERT WITH CHECK(rastreia.partner_actor() IS NOT NULL);

-- The provisioning guards accept a partner only for its own companies and their units.
CREATE OR REPLACE FUNCTION rastreia.guard_master_unit_write() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE owner uuid; actor uuid:=rastreia.partner_actor();
BEGIN
 IF current_user='rastreia_runtime' AND NOT rastreia.is_master() THEN
  IF TG_OP='INSERT' AND TG_TABLE_NAME='companies' AND actor IS NOT NULL AND NEW.partner_id=actor THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME IN ('companies','stores') AND actor IS NOT NULL THEN
   SELECT company.partner_id INTO owner FROM companies company
    WHERE company.id=CASE WHEN TG_TABLE_NAME='stores' THEN NEW.company_id ELSE NEW.id END;
   IF owner=actor THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'MASTER_REQUIRED' USING ERRCODE='P0001';
 END IF;
 RETURN NEW;
END $$;

-- Monthly commission: one row per paid invoice, computed on everything paid for it.
CREATE OR REPLACE FUNCTION rastreia.partner_commission_apply(p_invoice uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE owner uuid; rate numeric(5,4); company uuid; paid numeric;
BEGIN
 SELECT c.partner_id,p.commission_rate,c.id INTO owner,rate,company
 FROM invoices i JOIN stores s ON s.id=i.store_id
 JOIN companies c ON c.id=s.company_id AND c.tenant_id=i.tenant_id
 LEFT JOIN partners p ON p.id=c.partner_id AND p.status='ACTIVE'
 WHERE i.id=p_invoice;
 IF owner IS NULL OR rate IS NULL OR rate<=0 THEN RETURN; END IF;
 SELECT COALESCE(sum(amount),0)*100 INTO paid FROM invoice_payments WHERE invoice_id=p_invoice;
 IF paid<=0 THEN RETURN; END IF;
 INSERT INTO partner_commissions(partner_id,company_id,invoice_id,kind,base_cents,rate,amount_cents)
  VALUES(owner,company,p_invoice,'MONTHLY',round(paid),rate,round(paid*rate))
  ON CONFLICT(invoice_id) WHERE kind='MONTHLY' DO NOTHING;
END $$;

-- Setup commission agreed on the sale, recorded once per company at provisioning time.
CREATE OR REPLACE FUNCTION rastreia.partner_setup_commission(p_partner uuid,p_company uuid,p_cents bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE rate numeric(5,4);
BEGIN
 IF p_cents IS NULL OR p_cents<=0 THEN RETURN; END IF;
 SELECT partner.commission_rate INTO rate FROM companies company JOIN partners partner ON partner.id=company.partner_id
  WHERE company.id=p_company AND company.partner_id=p_partner AND partner.status='ACTIVE';
 IF rate IS NULL THEN RAISE EXCEPTION 'PARTNER_COMPANY_MISMATCH' USING ERRCODE='23514'; END IF;
 INSERT INTO partner_commissions(partner_id,company_id,invoice_id,kind,base_cents,rate,amount_cents)
  VALUES(p_partner,p_company,NULL,'SETUP',p_cents,rate,p_cents)
  ON CONFLICT(company_id) WHERE kind='SETUP' DO NOTHING;
END $$;

-- Register a payout: every listed commission must be pending and belong to the partner, and add up to the total.
CREATE OR REPLACE FUNCTION rastreia.partner_settle(p_partner uuid,p_commissions uuid[],p_reference text,p_reason text,p_actor uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE settlement uuid; expected bigint;
BEGIN
 IF NOT rastreia.is_master() THEN RAISE EXCEPTION 'MASTER_REQUIRED' USING ERRCODE='P0001'; END IF;
 SELECT COALESCE(sum(amount_cents),0) INTO expected FROM partner_commissions
  WHERE partner_id=p_partner AND id=ANY(p_commissions) AND status='PENDING';
 IF cardinality(p_commissions) IS NULL OR cardinality(p_commissions)=0
  OR EXISTS(SELECT 1 FROM unnest(p_commissions) AS requested(id) WHERE NOT EXISTS(
   SELECT 1 FROM partner_commissions open WHERE open.id=requested.id AND open.partner_id=p_partner AND open.status='PENDING')) THEN
  RAISE EXCEPTION 'PARTNER_SETTLEMENT_MISMATCH' USING ERRCODE='23514';
 END IF;
 INSERT INTO partner_settlements(partner_id,total_cents,reference,reason,created_by)
  VALUES(p_partner,expected,p_reference,p_reason,p_actor) RETURNING id INTO settlement;
 UPDATE partner_commissions SET status='PAID',settlement_id=settlement,updated_at=now()
  WHERE partner_id=p_partner AND id=ANY(p_commissions) AND status='PENDING';
 RETURN settlement;
END $$;

-- Reads for the partner routes; the tables themselves stay Master-only.
CREATE OR REPLACE FUNCTION rastreia.partner_self()
RETURNS TABLE(id uuid,name text,email citext,"commissionRate" numeric(5,4),status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT p.id,p.name,p.email,p.commission_rate AS "commissionRate",p.status FROM partners p WHERE p.id=rastreia.partner_actor()
$$;
CREATE OR REPLACE FUNCTION rastreia.partner_companies()
RETURNS TABLE(id uuid,"tenantId" uuid,name text,"legalName" text,"tenantName" text,status text,version integer,
 "fiscalConfigured" boolean,"businessActivity" text,"createdAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT c.id,c.tenant_id AS "tenantId",c.name,c.legal_name AS "legalName",t.name AS "tenantName",c.status,c.version,(c.tax_id_encrypted IS NOT NULL) AS "fiscalConfigured",
  c.business_activity AS "businessActivity",c.created_at AS "createdAt"
 FROM companies c JOIN tenants t ON t.id=c.tenant_id
 WHERE c.partner_id=rastreia.partner_actor() ORDER BY c.created_at DESC,c.id
$$;
CREATE OR REPLACE FUNCTION rastreia.partner_company_units()
RETURNS TABLE(id uuid,"companyId" uuid,name text,status text,city text,state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT s.id,s.company_id AS "companyId",s.name,s.status::text,s.city,s.state::text FROM stores s
 JOIN companies c ON c.id=s.company_id WHERE c.partner_id=rastreia.partner_actor() ORDER BY s.name,s.id
$$;
CREATE OR REPLACE FUNCTION rastreia.partner_commission_list()
RETURNS TABLE(id uuid,kind text,"companyName" text,"invoicePeriod" date,"baseCents" text,rate numeric(5,4),
 "amountCents" text,status text,"settlementId" uuid,"createdAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT k.id,k.kind,c.name AS "companyName",i.period AS "invoicePeriod",k.base_cents::text AS "baseCents",k.rate,k.amount_cents::text AS "amountCents",k.status,k.settlement_id AS "settlementId",k.created_at AS "createdAt"
 FROM partner_commissions k JOIN companies c ON c.id=k.company_id
 LEFT JOIN invoices i ON i.id=k.invoice_id
 WHERE k.partner_id=rastreia.partner_actor() ORDER BY k.created_at DESC,k.id
$$;
CREATE OR REPLACE FUNCTION rastreia.partner_settlement_list()
RETURNS TABLE(id uuid,"totalCents" text,reference text,"createdAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT s.id,s.total_cents::text AS "totalCents",s.reference,s.created_at AS "createdAt" FROM partner_settlements s
 WHERE s.partner_id=rastreia.partner_actor() ORDER BY s.created_at DESC,s.id
$$;

-- Pix settlement gains the commission step; everything else is as in migration 0083.
CREATE OR REPLACE FUNCTION rastreia.invoice_pix_settle(p_charge uuid,p_cents bigint,p_end_to_end text,p_paid_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE charge invoice_pix_charges%ROWTYPE; invoice invoices%ROWTYPE; settled boolean;
BEGIN
 SELECT * INTO charge FROM invoice_pix_charges WHERE id=p_charge FOR UPDATE;
 IF NOT FOUND OR charge.status NOT IN ('REQUESTED','PENDING','EXPIRED','REVIEW_REQUIRED','CANCELLED') OR charge.paid_at IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO invoice FROM invoices WHERE id=charge.invoice_id FOR UPDATE;
 IF invoice.status NOT IN ('ISSUED','OVERDUE','DELINQUENT') THEN
  UPDATE invoice_pix_charges SET status='REVIEW_REQUIRED',review_reason='PAID_AFTER_CLOSED',paid_at=p_paid_at,end_to_end_id=p_end_to_end,
   paid_amount_cents=p_cents,updated_at=now() WHERE id=p_charge; RETURN NULL;
 END IF;
 IF p_cents<>charge.amount_cents THEN
  UPDATE invoice_pix_charges SET status='REVIEW_REQUIRED',review_reason='AMOUNT_MISMATCH',paid_at=p_paid_at,end_to_end_id=p_end_to_end,
   paid_amount_cents=p_cents,updated_at=now() WHERE id=p_charge; RETURN NULL;
 END IF;
 IF ((SELECT COALESCE(sum(amount),0) FROM invoice_items WHERE invoice_id=charge.invoice_id)
   -(SELECT COALESCE(sum(amount),0) FROM invoice_payments WHERE invoice_id=charge.invoice_id))*100<>charge.amount_cents THEN
  UPDATE invoice_pix_charges SET status='REVIEW_REQUIRED',review_reason='BALANCE_CHANGED',paid_at=p_paid_at,end_to_end_id=p_end_to_end,
   paid_amount_cents=p_cents,updated_at=now() WHERE id=p_charge; RETURN NULL;
 END IF;
 INSERT INTO invoice_payments(tenant_id,invoice_id,amount,paid_at,method,source,provider,external_id,idempotency_key,reason)  VALUES(charge.tenant_id,charge.invoice_id,p_cents/100.0,p_paid_at,'PIX','PIX','BTG',p_end_to_end,'invoice-pix:'||p_end_to_end,
   'Pagamento Pix confirmado pelo banco na conta recebedora da plataforma.')
  ON CONFLICT DO NOTHING RETURNING true INTO settled;
 IF NOT COALESCE(settled,false) THEN RETURN NULL; END IF;
 UPDATE invoice_pix_charges SET status='PAID',paid_at=p_paid_at,end_to_end_id=p_end_to_end,paid_amount_cents=p_cents,updated_at=now() WHERE id=p_charge;
 UPDATE invoices SET status='PAID',version=version+1,paid_at=paid_at,updated_at=now() WHERE id=charge.invoice_id;
 INSERT INTO invoice_status_history(tenant_id,invoice_id,from_status,to_status,reason)
  VALUES(charge.tenant_id,charge.invoice_id,invoice.status,'PAID','Pagamento Pix confirmado pelo banco.');
 UPDATE unit_financial_holds hold SET released_at=now(),scheduled_at=NULL,updated_at=now()
 WHERE hold.store_id=invoice.store_id AND hold.released_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM invoices open WHERE open.store_id=invoice.store_id AND open.status='DELINQUENT');
 PERFORM rastreia.partner_commission_apply(charge.invoice_id);
 INSERT INTO platform_audit_logs(action,entity_type,entity_id,target_tenant_id,after_data,reason)
  VALUES('invoice.paid_pix','invoice',charge.invoice_id,charge.tenant_id,json_build_object('amountCents',p_cents,'endToEndId',p_end_to_end),
   'Pagamento Pix confirmado pelo banco.');
 RETURN charge.invoice_id;
END $$;

DO $$ DECLARE signature text; BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'partner_actor()','resolve_partner_email(text)','partner_commission_apply(uuid)','partner_setup_commission(uuid,uuid,bigint)',
  'partner_settle(uuid,uuid[],text,text,uuid)','partner_self()','partner_companies()','partner_company_units()',
  'partner_commission_list()','partner_settlement_list()','invoice_pix_settle(uuid,bigint,text,timestamptz)'] LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION rastreia.%s FROM PUBLIC',signature);
  EXECUTE format('GRANT EXECUTE ON FUNCTION rastreia.%s TO rastreia_runtime',signature);
 END LOOP;
END $$;
