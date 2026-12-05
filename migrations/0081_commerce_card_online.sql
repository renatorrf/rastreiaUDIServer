SET LOCAL search_path=rastreia,public;

-- Online card payments through BTG Pay payment links (hosted card page).
ALTER TABLE btg_platform_applications ADD COLUMN payment_link_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE btg_platform_applications ADD COLUMN payment_link_webhook_id uuid;
GRANT UPDATE(payment_link_enabled,payment_link_webhook_id) ON btg_platform_applications TO rastreia_runtime;

ALTER TABLE commerce_payment_settings ADD COLUMN card_online_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE commerce_payment_settings ADD COLUMN card_max_installments integer NOT NULL DEFAULT 1 CHECK(card_max_installments BETWEEN 1 AND 24);
GRANT UPDATE(card_online_enabled,card_max_installments) ON commerce_payment_settings TO rastreia_runtime;

ALTER TABLE commerce_orders DROP CONSTRAINT commerce_orders_payment_method_check;
ALTER TABLE commerce_orders ADD CONSTRAINT commerce_orders_payment_method_check CHECK(payment_method IN('ARRANGE','PIX','CARD_PRESENT','CARD_ONLINE'));

CREATE TABLE commerce_card_payments (
 order_id uuid PRIMARY KEY REFERENCES commerce_orders(id),
 status text NOT NULL DEFAULT 'CREATED' CHECK(status IN ('CREATED','REQUESTED','PENDING','PAID','EXPIRED','REVIEW_REQUIRED')),
 company_id uuid NOT NULL REFERENCES companies(id),settings_version integer,tax_id text,
 provider_id text,link_name text,link_url text,
 expires_at timestamptz NOT NULL,paid_at timestamptz,paid_amount_cents bigint,collection_id text,
 refund_required boolean NOT NULL DEFAULT false,review_reason text,
 next_check_at timestamptz NOT NULL DEFAULT now(),created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(company_id,provider_id)
);
ALTER TABLE commerce_card_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_card_payments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON commerce_card_payments FROM PUBLIC,rastreia_runtime;
CREATE INDEX commerce_card_due ON commerce_card_payments(next_check_at) WHERE paid_at IS NULL;

-- Same receipt discipline as the Pix webhook: authenticated id, idempotent key.
CREATE TABLE btg_card_webhook_receipts (
 company_id uuid NOT NULL REFERENCES companies(id),
 event_key text NOT NULL CHECK(length(event_key)=64),
 order_id uuid NOT NULL REFERENCES commerce_card_payments(order_id),
 received_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,event_key)
);
ALTER TABLE btg_card_webhook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE btg_card_webhook_receipts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON btg_card_webhook_receipts FROM PUBLIC,rastreia_runtime;
CREATE INDEX btg_card_webhook_receipts_date ON btg_card_webhook_receipts(received_at);

-- Checkout accepts CARD_ONLINE; minimum charge is R$ 5,00 per the BTG payment link.
ALTER FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) RENAME TO commerce_checkout_for_approval_flow3;
REVOKE ALL ON FUNCTION commerce_checkout_for_approval_flow3(uuid,text,integer,text,text,uuid,timestamptz,integer,text) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_checkout_for_approval(requested_cart uuid,owner_hash text,expected_version integer,payload_hash text,delivery_mode text,expected_profile uuid,expected_profile_updated timestamptz,payment_version integer,chosen_method text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE cart commerce_guest_carts%ROWTYPE; settings commerce_payment_settings%ROWTYPE; result jsonb; new_id uuid; total bigint;
BEGIN
 SELECT * INTO cart FROM commerce_guest_carts WHERE id=requested_cart AND token_hash=owner_hash FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Cart not found' USING ERRCODE='P0002'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||cart.store_id::text));
 IF EXISTS(SELECT 1 FROM commerce_orders WHERE cart_id=cart.id) THEN
  RETURN commerce_checkout_before_pix(requested_cart,owner_hash,expected_version,payload_hash,delivery_mode,expected_profile,expected_profile_updated);
 END IF;
 SELECT * INTO settings FROM commerce_payment_settings WHERE store_id=cart.store_id FOR SHARE;
 IF payment_version IS NULL OR payment_version<>coalesce(settings.version,0) THEN RAISE EXCEPTION 'Payment settings changed' USING ERRCODE='40001'; END IF;
 IF chosen_method IS NULL OR chosen_method NOT IN('PIX','CARD_PRESENT','CARD_ONLINE')
  OR (chosen_method='PIX' AND NOT coalesce(settings.enabled,false))
  OR (chosen_method='CARD_ONLINE' AND NOT coalesce(settings.card_online_enabled,false))
 THEN RAISE EXCEPTION 'Payment method unavailable' USING ERRCODE='22023'; END IF;
 result:=commerce_checkout_before_pix(requested_cart,owner_hash,expected_version,payload_hash,delivery_mode,expected_profile,expected_profile_updated);
 new_id:=(result->>'id')::uuid;
 total:=(result->>'subtotalCents')::bigint+(CASE WHEN delivery_mode='DELIVERY' THEN coalesce(settings.delivery_fee_cents,0) ELSE 0 END);
 IF delivery_mode='DELIVERY' AND EXISTS(SELECT 1 FROM commerce_orders WHERE id=new_id AND
  (coalesce(address->>'state','') !~ '^[A-Z]{2}$' OR (address->>'latitude')::numeric NOT BETWEEN -90 AND 90 OR (address->>'longitude')::numeric NOT BETWEEN -180 AND 180))
 THEN RAISE EXCEPTION 'Complete the delivery address' USING ERRCODE='22023'; END IF;
 IF chosen_method<>'CARD_PRESENT' AND total<=0 THEN RAISE EXCEPTION 'Charge amount must be positive' USING ERRCODE='22023'; END IF;
 IF chosen_method='CARD_ONLINE' AND total<500 THEN RAISE EXCEPTION 'Card charge below minimum' USING ERRCODE='22023'; END IF;
 UPDATE commerce_orders SET flow_version=3,payment_method=chosen_method,
  delivery_fee_cents=CASE WHEN delivery_mode='DELIVERY' THEN coalesce(settings.delivery_fee_cents,0) ELSE 0 END WHERE id=new_id;
 IF chosen_method<>'CARD_PRESENT' THEN
  UPDATE commerce_orders SET status='WAITING_PAYMENT',approval_kind='AUTOMATIC',reservation_expires_at=now()+interval '15 minutes',version=version+1,updated_at=now() WHERE id=new_id;
  UPDATE commerce_order_events SET status='WAITING_PAYMENT' WHERE order_id=new_id;
  IF chosen_method='PIX' THEN
   INSERT INTO commerce_pix_payments(order_id,company_id,expires_at) SELECT o.id,s.company_id,o.reservation_expires_at FROM commerce_orders o JOIN stores s ON s.id=o.store_id WHERE o.id=new_id;
   INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(new_id,'WAITING_PAYMENT','Pedido criado. Conclua o pagamento para liberar o atendimento.',current_user_id());
  ELSE
   INSERT INTO commerce_card_payments(order_id,company_id,expires_at) SELECT o.id,s.company_id,o.reservation_expires_at FROM commerce_orders o JOIN stores s ON s.id=o.store_id WHERE o.id=new_id;
   INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(new_id,'WAITING_PAYMENT','Pedido criado. Pague com cartão para liberar o atendimento.',current_user_id());
  END IF;
 ELSE
  UPDATE commerce_order_events SET reason='Aguardando aprovação da loja. Nenhuma cobrança foi gerada.' WHERE order_id=new_id;
 END IF;
 RETURN commerce_order_read(new_id);
END $$;
REVOKE ALL ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) TO rastreia_runtime;

-- Bank-confirmed card cash mirrors the Pix rules.
CREATE FUNCTION commerce_card_settle(requested_order uuid,bank_cents bigint,bank_collection text,bank_paid_at timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE; payment commerce_card_payments%ROWTYPE; day date; previous_actor text; actor uuid; entry_id uuid;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||(SELECT store_id FROM commerce_orders WHERE id=requested_order)));
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order FOR UPDATE;
 SELECT * INTO payment FROM commerce_card_payments WHERE order_id=ord.id FOR UPDATE;
 IF NOT FOUND OR payment.paid_at IS NOT NULL THEN RETURN; END IF;
 IF bank_cents IS NULL OR bank_cents<=0 OR bank_collection IS NULL OR bank_paid_at IS NULL OR bank_paid_at>now()+interval '5 minutes' THEN RAISE EXCEPTION 'Invalid bank payment'; END IF;
 UPDATE commerce_card_payments SET paid_at=bank_paid_at,paid_amount_cents=bank_cents,collection_id=bank_collection,
  status=CASE WHEN ord.status='WAITING_PAYMENT' AND bank_cents=ord.subtotal_cents+ord.delivery_fee_cents AND bank_paid_at<=payment.expires_at THEN 'PAID' ELSE 'REVIEW_REQUIRED' END,
  refund_required=(ord.status<>'WAITING_PAYMENT' OR bank_cents<>ord.subtotal_cents+ord.delivery_fee_cents OR bank_paid_at>payment.expires_at)
 WHERE order_id=ord.id;
 day:=(bank_paid_at AT TIME ZONE 'America/Sao_Paulo')::date;
 previous_actor:=current_setting('app.user_id',true);PERFORM set_config('app.user_id',ord.customer_user_id::text,true);
 INSERT INTO commerce_finance_entries(tenant_id,store_id,order_id,description,direction,dre_group,amount_cents,competence_date,due_date,created_by)
 VALUES(ord.tenant_id,ord.store_id,ord.id,'Cartão do pedido #'||ord.number,'IN','CASH_ONLY',bank_cents,day,day,ord.customer_user_id) RETURNING id INTO entry_id;
 INSERT INTO commerce_finance_settlements(tenant_id,store_id,entry_id,amount_cents,paid_date,method,note,created_by)
 VALUES(ord.tenant_id,ord.store_id,entry_id,bank_cents,day,'CARD','Confirmação bancária BTG',ord.customer_user_id);
 PERFORM set_config('app.user_id',coalesce(previous_actor,''),true);
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order FOR UPDATE;
 IF (SELECT status='PAID' FROM commerce_card_payments WHERE order_id=ord.id) THEN
  UPDATE commerce_orders SET status='RECEIVED',version=version+1,updated_at=now() WHERE id=ord.id;
  INSERT INTO commerce_order_events(order_id,status,reason) VALUES(ord.id,'RECEIVED','Pagamento com cartão confirmado pelo banco. Pedido liberado para a loja.');
  IF ord.flow_version>=3 AND ord.approval_kind='AUTOMATIC' AND commerce_store_open(ord.store_id) THEN
   actor:=commerce_store_actor(ord.store_id);
   IF actor IS NOT NULL THEN
    UPDATE commerce_orders SET approved_by=actor WHERE id=ord.id AND approved_by IS NULL;
    PERFORM commerce_apply_approved_state(ord.id,'CONFIRMED','Pagamento com cartão confirmado pelo banco. Atendimento liberado automaticamente.',actor);
    PERFORM pg_notify('rastreia_operation_changed',json_build_object('reason','commerce_order_confirmed','storeId',ord.store_id,'orderId',ord.id)::text);
    RETURN;
   END IF;
  END IF;
  UPDATE commerce_orders SET approved_by=COALESCE(approved_by,commerce_store_actor(ord.store_id)) WHERE id=ord.id AND approved_by IS NULL;
 ELSE
  INSERT INTO commerce_order_events(order_id,status,reason) VALUES(ord.id,ord.status,'Pagamento requer conferência da loja; não houve liberação automática.');
 END IF;
END $$;
REVOKE ALL ON FUNCTION commerce_card_settle(uuid,bigint,text,timestamptz) FROM PUBLIC,rastreia_runtime;

-- Cancelled/expired orders release card charges exactly like Pix ones.
ALTER FUNCTION commerce_apply_approved_state(uuid,text,text,uuid) RENAME TO commerce_apply_approved_state_card;
REVOKE ALL ON FUNCTION commerce_apply_approved_state_card(uuid,text,text,uuid) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_apply_approved_state(requested_order uuid,next_status text,change_reason text,actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE; item record; balance commerce_inventory_balances%ROWTYPE; delta integer; previous_actor text;
BEGIN
 SELECT * INTO STRICT ord FROM commerce_orders WHERE id=requested_order FOR UPDATE;
 previous_actor:=current_setting('app.user_id',true);PERFORM set_config('app.user_id',actor::text,true);
 IF next_status='CONFIRMED' AND ord.status NOT IN('RECEIVED','WAITING_PAYMENT') THEN RAISE EXCEPTION 'Invalid confirmation'; END IF;
 IF next_status IN('CONFIRMED','CANCELLED') THEN
  FOR item IN SELECT * FROM commerce_order_items WHERE order_id=ord.id ORDER BY variant_id LOOP
   IF item.stocked THEN
    SELECT * INTO STRICT balance FROM commerce_inventory_balances WHERE variant_id=item.variant_id FOR UPDATE;
    delta:=CASE WHEN next_status='CONFIRMED' THEN -item.quantity WHEN next_status='CANCELLED' AND ord.status IN('CONFIRMED','READY_PICKUP') THEN item.quantity ELSE 0 END;
    IF next_status='CONFIRMED' THEN UPDATE commerce_order_items SET financial_unit_cost_cents=balance.average_cost_cents WHERE order_id=ord.id AND variant_id=item.variant_id; END IF;
    UPDATE commerce_inventory_balances SET on_hand=on_hand+delta,reserved=reserved-CASE WHEN ord.status IN('RECEIVED','WAITING_PAYMENT') THEN item.quantity ELSE 0 END,version=version+1,updated_at=now() WHERE variant_id=item.variant_id;
    IF delta<>0 THEN
     INSERT INTO commerce_inventory_movements(tenant_id,store_id,variant_id,kind,delta,before_quantity,after_quantity,reason,actor_user_id,unit_cost_cents,order_id)
     VALUES(ord.tenant_id,ord.store_id,item.variant_id,CASE WHEN delta<0 THEN 'EXIT' ELSE 'RETURN' END,delta,balance.on_hand,balance.on_hand+delta,'Pedido catálogo #'||ord.number||': '||next_status,actor,CASE WHEN delta<0 THEN balance.average_cost_cents ELSE item.financial_unit_cost_cents END,ord.id);
    END IF;
   ELSIF next_status='CONFIRMED' THEN
    UPDATE commerce_order_items SET financial_unit_cost_cents=(SELECT nullif(v.cost_cents,0) FROM commerce_variants v WHERE v.id=item.variant_id) WHERE order_id=ord.id AND variant_id=item.variant_id;
   END IF;
  END LOOP;
 END IF;
 UPDATE commerce_orders SET status=next_status,version=version+1,updated_at=now() WHERE id=ord.id;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,next_status,change_reason,actor);
 IF next_status='CANCELLED' THEN
  UPDATE commerce_pix_payments SET refund_required=paid_at IS NOT NULL,status=CASE WHEN paid_at IS NULL AND status<>'REVIEW_REQUIRED' THEN 'EXPIRED' ELSE status END WHERE order_id=ord.id;
  UPDATE commerce_card_payments SET refund_required=paid_at IS NOT NULL,status=CASE WHEN paid_at IS NULL AND status<>'REVIEW_REQUIRED' THEN 'EXPIRED' ELSE status END WHERE order_id=ord.id;
 END IF;
 PERFORM set_config('app.user_id',coalesce(previous_actor,''),true);
END $$;
REVOKE ALL ON FUNCTION commerce_apply_approved_state(uuid,text,text,uuid) FROM PUBLIC,rastreia_runtime;

ALTER FUNCTION commerce_expire_store_orders(uuid) RENAME TO commerce_expire_store_orders_card;
REVOKE ALL ON FUNCTION commerce_expire_store_orders_card(uuid) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_expire_store_orders(requested_store uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord record; item record; expired integer:=0;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||requested_store::text));
 FOR ord IN SELECT * FROM commerce_orders WHERE store_id=requested_store AND reservation_expires_at<=now()
 AND (status='WAITING_PAYMENT' OR (status='RECEIVED' AND (flow_version=2 OR payment_method='ARRANGE'))) ORDER BY id FOR UPDATE LOOP
  FOR item IN SELECT * FROM commerce_order_items WHERE order_id=ord.id AND stocked ORDER BY variant_id LOOP
   UPDATE commerce_inventory_balances SET reserved=reserved-item.quantity,version=version+1,updated_at=now() WHERE variant_id=item.variant_id;
  END LOOP;
  UPDATE commerce_orders SET status='EXPIRED',version=version+1,updated_at=now() WHERE id=ord.id;
  UPDATE commerce_pix_payments SET status=CASE WHEN status='REVIEW_REQUIRED' THEN status ELSE 'EXPIRED' END WHERE order_id=ord.id AND paid_at IS NULL;
  UPDATE commerce_card_payments SET status=CASE WHEN status='REVIEW_REQUIRED' THEN status ELSE 'EXPIRED' END WHERE order_id=ord.id AND paid_at IS NULL;
  INSERT INTO commerce_order_events(order_id,status,reason) VALUES(ord.id,'EXPIRED',CASE WHEN ord.status='WAITING_PAYMENT' THEN 'Prazo de pagamento encerrado. Não pague este código ou link.' ELSE 'Prazo de aprovação da loja encerrado.' END);
  expired:=expired+1;
 END LOOP;
 RETURN expired;
END $$;
REVOKE ALL ON FUNCTION commerce_expire_store_orders(uuid) FROM PUBLIC,rastreia_runtime;

ALTER FUNCTION commerce_customer_cancel(uuid,text) RENAME TO commerce_customer_cancel_card;
REVOKE ALL ON FUNCTION commerce_customer_cancel_card(uuid,text) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_customer_cancel(requested_order uuid,change_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE; item record;
BEGIN
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order AND customer_user_id=current_user_id() AND flow_version=3 FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE='P0002'; END IF;
 IF ord.status NOT IN('RECEIVED','WAITING_PAYMENT') OR ord.delivery_id IS NOT NULL
  OR EXISTS(SELECT 1 FROM commerce_pix_payments p WHERE p.order_id=ord.id AND p.status='PAID')
  OR EXISTS(SELECT 1 FROM commerce_card_payments p WHERE p.order_id=ord.id AND p.status='PAID')
 THEN RAISE EXCEPTION 'Cancel window closed' USING ERRCODE='22023'; END IF;
 IF change_reason IS NULL OR length(trim(change_reason)) NOT BETWEEN 5 AND 500 THEN RAISE EXCEPTION 'Reason required' USING ERRCODE='22023'; END IF;
 FOR item IN SELECT * FROM commerce_order_items WHERE order_id=ord.id AND stocked ORDER BY variant_id LOOP
  UPDATE commerce_inventory_balances SET reserved=reserved-item.quantity,version=version+1,updated_at=now() WHERE variant_id=item.variant_id;
 END LOOP;
 UPDATE commerce_orders SET status='CANCELLED',version=version+1,updated_at=now() WHERE id=ord.id;
 UPDATE commerce_pix_payments SET status=CASE WHEN status='REVIEW_REQUIRED' THEN status ELSE 'EXPIRED' END WHERE order_id=ord.id AND paid_at IS NULL;
 UPDATE commerce_card_payments SET status=CASE WHEN status='REVIEW_REQUIRED' THEN status ELSE 'EXPIRED' END WHERE order_id=ord.id AND paid_at IS NULL;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,'CANCELLED',trim(change_reason),current_user_id());
 RETURN commerce_order_read(ord.id);
END $$;
REVOKE ALL ON FUNCTION commerce_customer_cancel(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_customer_cancel(uuid,text) TO rastreia_runtime;

ALTER FUNCTION commerce_refund_mark(uuid,uuid) RENAME TO commerce_refund_mark_card;
REVOKE ALL ON FUNCTION commerce_refund_mark_card(uuid,uuid) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_refund_mark(requested_order uuid,requested_store uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE; pending boolean; entry_id uuid; day date;
BEGIN
 IF NOT commerce_manage_store(requested_store) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||requested_store::text));
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order AND store_id=requested_store FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE='P0002'; END IF;
 SELECT EXISTS(SELECT 1 FROM commerce_pix_payments WHERE order_id=ord.id AND refund_required)
  OR EXISTS(SELECT 1 FROM commerce_card_payments WHERE order_id=ord.id AND refund_required) INTO pending;
 IF NOT pending THEN RAISE EXCEPTION 'No pending refund' USING ERRCODE='22023'; END IF;
 UPDATE commerce_pix_payments SET refund_required=false WHERE order_id=ord.id AND refund_required;
 UPDATE commerce_card_payments SET refund_required=false WHERE order_id=ord.id AND refund_required;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,ord.status,'Devolução registrada pela loja após o reembolso ao cliente.',current_user_id());
 RETURN commerce_order_read(ord.id);
END $$;
REVOKE ALL ON FUNCTION commerce_refund_mark(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_refund_mark(uuid,uuid) TO rastreia_runtime;

ALTER FUNCTION commerce_order_read(uuid) RENAME TO commerce_order_read_card;
REVOKE ALL ON FUNCTION commerce_order_read_card(uuid) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_order_read(requested_order uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT commerce_order_read_card(o.id)
  ||jsonb_build_object('payment',CASE WHEN EXISTS(SELECT 1 FROM commerce_card_payments c WHERE c.order_id=o.id)
   THEN (SELECT jsonb_build_object('status',c.status,'expiresAt',c.expires_at,'paidAt',c.paid_at,'refundRequired',c.refund_required,
    'linkUrl',CASE WHEN c.status='PENDING' AND c.expires_at>now() AND o.status='WAITING_PAYMENT' THEN c.link_url ELSE NULL END)
    FROM commerce_card_payments c WHERE c.order_id=o.id)
   ELSE (SELECT jsonb_build_object('status',p.status,'expiresAt',p.expires_at,'paidAt',p.paid_at,'refundRequired',p.refund_required,
    'copyPaste',CASE WHEN p.status='PENDING' AND p.expires_at>now() AND o.status='WAITING_PAYMENT' THEN p.emv ELSE NULL END)
    FROM commerce_pix_payments p WHERE p.order_id=o.id) END,'cardOnline',o.payment_method='CARD_ONLINE')
 FROM commerce_orders o WHERE o.id=requested_order AND (o.customer_user_id=current_user_id() OR (o.tenant_id=current_tenant_id() AND commerce_manage_store(o.store_id)))
$$;
REVOKE ALL ON FUNCTION commerce_order_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_order_read(uuid) TO rastreia_runtime;

ALTER FUNCTION commerce_payment_quote(uuid,text) RENAME TO commerce_payment_quote_card;
REVOKE ALL ON FUNCTION commerce_payment_quote_card(uuid,text) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_payment_quote(requested_cart uuid,owner_hash text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT jsonb_build_object('enabled',coalesce(s.enabled,false),'version',coalesce(s.version,0),'deliveryFeeCents',coalesce(s.delivery_fee_cents,0),
  'cardOnline',coalesce(s.card_online_enabled,false),'cardMaxInstallments',coalesce(s.card_max_installments,1))
 FROM commerce_guest_carts c LEFT JOIN commerce_payment_settings s ON s.store_id=c.store_id
 WHERE c.id=requested_cart AND c.token_hash=owner_hash
$$;
REVOKE ALL ON FUNCTION commerce_payment_quote(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_payment_quote(uuid,text) TO rastreia_runtime;
