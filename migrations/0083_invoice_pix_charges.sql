SET LOCAL search_path=rastreia,public;

-- Emission of the monthly subscription no longer waits for the Master; off keeps today's draft.
ALTER TABLE billing_profiles ADD COLUMN auto_issue boolean NOT NULL DEFAULT true;

-- Pix charges of invoices, received in the platform's own BTG account (btg_platform_receivers).
CREATE TABLE invoice_pix_charges (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant_id uuid NOT NULL REFERENCES tenants(id),invoice_id uuid NOT NULL,
 status text NOT NULL DEFAULT 'CREATED' CHECK(status IN ('CREATED','REQUESTED','PENDING','PAID','EXPIRED','REVIEW_REQUIRED','FAILED','CANCELLED')),
 amount_cents bigint NOT NULL CHECK(amount_cents>0),
 tax_id text,pix_key text,provider_id text,tx_id text,location_id text,emv text,
 failure_reason text,review_reason text,
 expires_at timestamptz,paid_at timestamptz,end_to_end_id text,paid_amount_cents bigint,
 next_check_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(invoice_id,tenant_id) REFERENCES invoices(id,tenant_id),UNIQUE(provider_id)
);
-- One open charge per invoice; terminal charges stay as history.
CREATE UNIQUE INDEX invoice_pix_charges_open_idx ON invoice_pix_charges(invoice_id)
 WHERE status IN ('CREATED','REQUESTED','PENDING');
CREATE INDEX invoice_pix_charges_check_idx ON invoice_pix_charges(next_check_at) WHERE status IN ('CREATED','REQUESTED','PENDING');
ALTER TABLE invoice_pix_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_pix_charges FORCE ROW LEVEL SECURITY;
CREATE POLICY invoice_charges_read ON invoice_pix_charges FOR SELECT
 USING(EXISTS(SELECT 1 FROM invoices WHERE id=invoice_id));
GRANT SELECT ON invoice_pix_charges TO rastreia_runtime;

-- Bank-confirmed payments arrive without a Master actor and exactly once per bank transaction.
ALTER TABLE invoice_payments DROP CONSTRAINT invoice_payments_source_check;
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_source_check CHECK(source IN ('MANUAL','PIX'));
ALTER TABLE invoice_payments ALTER COLUMN actor_platform_admin_id DROP NOT NULL;
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_external_unique UNIQUE(provider,external_id);

-- Settle a charge only from data read by the worker on the authenticated bank API.
CREATE OR REPLACE FUNCTION rastreia.invoice_pix_settle(p_charge uuid,p_cents bigint,p_end_to_end text,p_paid_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE charge invoice_pix_charges%ROWTYPE; invoice invoices%ROWTYPE; settled boolean;
BEGIN
 SELECT * INTO charge FROM invoice_pix_charges WHERE id=p_charge FOR UPDATE;
 IF NOT FOUND OR charge.status NOT IN ('REQUESTED','PENDING','EXPIRED','REVIEW_REQUIRED','CANCELLED') OR charge.paid_at IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO invoice FROM invoices WHERE id=charge.invoice_id FOR UPDATE;
 IF invoice.status NOT IN ('ISSUED','OVERDUE','DELINQUENT') THEN
  -- Paid by the customer after a manual settlement or cancellation: money to return, never a second credit.
  UPDATE invoice_pix_charges SET status='REVIEW_REQUIRED',review_reason='PAID_AFTER_CLOSED',paid_at=p_paid_at,end_to_end_id=p_end_to_end,
   paid_amount_cents=p_cents,updated_at=now() WHERE id=p_charge; RETURN NULL;
 END IF;
 IF p_cents<>charge.amount_cents THEN
  UPDATE invoice_pix_charges SET status='REVIEW_REQUIRED',review_reason='AMOUNT_MISMATCH',paid_at=p_paid_at,end_to_end_id=p_end_to_end,
   paid_amount_cents=p_cents,updated_at=now() WHERE id=p_charge; RETURN NULL;
 END IF;
 -- A manual payment after the charge was created changes the balance: never credit the old amount.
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
 -- Same rule as reconcileFinancialHold(): the unit is unblocked when no delinquent invoice remains.
 UPDATE unit_financial_holds hold SET released_at=now(),scheduled_at=NULL,updated_at=now()
 WHERE hold.store_id=invoice.store_id AND hold.released_at IS NULL
  AND NOT EXISTS(SELECT 1 FROM invoices open WHERE open.store_id=invoice.store_id AND open.status='DELINQUENT');
 INSERT INTO platform_audit_logs(action,entity_type,entity_id,target_tenant_id,after_data,reason)
  VALUES('invoice.paid_pix','invoice',charge.invoice_id,charge.tenant_id,json_build_object('amountCents',p_cents,'endToEndId',p_end_to_end),
   'Pagamento Pix confirmado pelo banco.');
 RETURN charge.invoice_id;
END $$;

-- Open charges stop following an invoice that was paid or cancelled by the Master.
-- The bank charge of a PENDING row still exists, so its polling continues to detect a late payment.
CREATE OR REPLACE FUNCTION rastreia.invoice_pix_close(p_invoice uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 UPDATE invoice_pix_charges SET status='CANCELLED',next_check_at=now(),updated_at=now()
 WHERE invoice_id=p_invoice AND status IN ('CREATED','REQUESTED','PENDING')
$$;
CREATE OR REPLACE FUNCTION rastreia.invoice_pix_closed() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN PERFORM invoice_pix_close(NEW.id); RETURN NULL; END $$;
CREATE TRIGGER invoice_pix_closed AFTER UPDATE OF status ON invoices
 FOR EACH ROW WHEN(NEW.status IN ('PAID','CANCELLED') AND OLD.status IS DISTINCT FROM NEW.status)
 EXECUTE PROCEDURE invoice_pix_closed();

-- Monthly invoice issued by the worker, only when the receiver is ready (checked by the caller).
CREATE OR REPLACE FUNCTION rastreia.invoice_auto_issue(p_invoice uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN
 UPDATE invoices SET status='ISSUED',issued_at=now(),version=version+1,updated_at=now() WHERE id=p_invoice AND status='DRAFT';
 IF NOT FOUND THEN RETURN false; END IF;
 INSERT INTO invoice_status_history(tenant_id,invoice_id,from_status,to_status,reason)
  SELECT tenant_id,id,'DRAFT','ISSUED','Emissão automática pelos dados de faturamento da unidade.' FROM invoices WHERE id=p_invoice;
 RETURN true;
END $$;

-- One charge per open invoice with a balance; valid until the due date plus grace, at least three more days.
CREATE OR REPLACE FUNCTION rastreia.invoice_pix_ensure(p_store uuid,p_tax text,p_pix text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE created integer;
BEGIN
 INSERT INTO invoice_pix_charges(tenant_id,invoice_id,amount_cents,expires_at,tax_id,pix_key)
 SELECT i.tenant_id,i.id,round(((SELECT COALESCE(sum(amount),0) FROM invoice_items WHERE invoice_id=i.id)
   -(SELECT COALESCE(sum(amount),0) FROM invoice_payments WHERE invoice_id=i.id))*100),
  GREATEST((((i.due_date+profile.grace_days)::date+time '23:59:59') AT TIME ZONE profile.timezone),now()+interval '3 days'),p_tax,p_pix
 FROM invoices i JOIN billing_profiles profile ON profile.store_id=i.store_id
 WHERE i.store_id=p_store AND i.status IN ('ISSUED','OVERDUE','DELINQUENT')
  AND (SELECT COALESCE(sum(amount),0) FROM invoice_items WHERE invoice_id=i.id)
   >(SELECT COALESCE(sum(amount),0) FROM invoice_payments WHERE invoice_id=i.id)
  AND NOT EXISTS(SELECT 1 FROM invoice_pix_charges c WHERE c.invoice_id=i.id
   AND c.status IN ('CREATED','REQUESTED','PENDING','FAILED','REVIEW_REQUIRED'));
 GET DIAGNOSTICS created=ROW_COUNT;RETURN created;
END $$;

-- A failed or blocked charge is abandoned by the Master; the worker then creates a fresh one for the current balance.
CREATE OR REPLACE FUNCTION rastreia.invoice_pix_retry(p_invoice uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE abandoned integer;
BEGIN
 UPDATE invoice_pix_charges SET status='CANCELLED',next_check_at=now(),updated_at=now()
  WHERE invoice_id=p_invoice AND status IN ('FAILED','REVIEW_REQUIRED');
 GET DIAGNOSTICS abandoned=ROW_COUNT;RETURN abandoned;
END $$;

REVOKE ALL ON FUNCTION rastreia.invoice_auto_issue(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION rastreia.invoice_pix_ensure(uuid,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION rastreia.invoice_pix_retry(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rastreia.invoice_auto_issue(uuid) TO rastreia_runtime;
GRANT EXECUTE ON FUNCTION rastreia.invoice_pix_ensure(uuid,text,text) TO rastreia_runtime;
GRANT EXECUTE ON FUNCTION rastreia.invoice_pix_retry(uuid) TO rastreia_runtime;

REVOKE ALL ON FUNCTION rastreia.invoice_pix_settle(uuid,bigint,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION rastreia.invoice_pix_close(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION rastreia.invoice_pix_closed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rastreia.invoice_pix_settle(uuid,bigint,text,timestamptz) TO rastreia_runtime;
GRANT EXECUTE ON FUNCTION rastreia.invoice_pix_close(uuid) TO rastreia_runtime;
