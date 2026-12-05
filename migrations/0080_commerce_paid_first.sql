SET LOCAL search_path=rastreia,public;

-- Pay-first flow: the charge is created at checkout and the delivery is released
-- automatically when the bank confirms (unless the store is closed).
ALTER TABLE commerce_orders ADD COLUMN approval_kind text NOT NULL DEFAULT 'STORE' CHECK(approval_kind IN('STORE','AUTOMATIC'));
ALTER TABLE commerce_orders DROP CONSTRAINT commerce_orders_flow_version_check;
ALTER TABLE commerce_orders ADD CONSTRAINT commerce_orders_flow_version_check CHECK(flow_version IN(1,2,3));

-- Working hours come from courier workday configuration: NULL opening means always open.
CREATE FUNCTION commerce_store_open(requested_store uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT s.opening_time IS NULL OR (
  extract(dow FROM (now() AT TIME ZONE t.timezone))::int=ANY(s.operating_weekdays)
  AND extract(dow FROM (now() AT TIME ZONE t.timezone+CASE WHEN s.closing_time<s.opening_time THEN interval '1 second' ELSE interval '0' END))::int=ANY(s.operating_weekdays)
  AND (now() AT TIME ZONE t.timezone)::time BETWEEN s.opening_time AND s.closing_time)
 FROM stores s JOIN tenants t ON t.id=s.tenant_id WHERE s.id=requested_store
$$;

-- Delivery RLS requires a real manager; the automatic release acts as the store.
CREATE FUNCTION commerce_store_actor(requested_store uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT m.user_id FROM tenant_users m JOIN users a ON a.id=m.user_id
 WHERE m.role='TENANT_MANAGER' AND m.status='ACTIVE' AND a.status='ACTIVE'
 AND has_store_access(m.user_id,requested_store)
 ORDER BY m.updated_at DESC,m.user_id LIMIT 1
$$;

REVOKE ALL ON FUNCTION commerce_store_open(uuid),commerce_store_actor(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_store_open(uuid),commerce_store_actor(uuid) TO rastreia_runtime;

-- New checkouts: same validation as approval flow, but a Pix order is created already
-- waiting payment; CARD_PRESENT still needs store approval.
ALTER FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) RENAME TO commerce_checkout_for_approval_flow2;
REVOKE ALL ON FUNCTION commerce_checkout_for_approval_flow2(uuid,text,integer,text,text,uuid,timestamptz,integer,text) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_checkout_for_approval(requested_cart uuid,owner_hash text,expected_version integer,payload_hash text,delivery_mode text,expected_profile uuid,expected_profile_updated timestamptz,payment_version integer,chosen_method text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE cart commerce_guest_carts%ROWTYPE; settings commerce_payment_settings%ROWTYPE; result jsonb; new_id uuid;
BEGIN
 SELECT * INTO cart FROM commerce_guest_carts WHERE id=requested_cart AND token_hash=owner_hash FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Cart not found' USING ERRCODE='P0002'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||cart.store_id::text));
 IF EXISTS(SELECT 1 FROM commerce_orders WHERE cart_id=cart.id) THEN
  RETURN commerce_checkout_before_pix(requested_cart,owner_hash,expected_version,payload_hash,delivery_mode,expected_profile,expected_profile_updated);
 END IF;
 SELECT * INTO settings FROM commerce_payment_settings WHERE store_id=cart.store_id FOR SHARE;
 IF payment_version IS NULL OR payment_version<>coalesce(settings.version,0) THEN RAISE EXCEPTION 'Payment settings changed' USING ERRCODE='40001'; END IF;
 IF chosen_method IS NULL OR chosen_method NOT IN('PIX','CARD_PRESENT') OR (chosen_method='PIX' AND NOT coalesce(settings.enabled,false)) THEN RAISE EXCEPTION 'Payment method unavailable' USING ERRCODE='22023'; END IF;
 result:=commerce_checkout_before_pix(requested_cart,owner_hash,expected_version,payload_hash,delivery_mode,expected_profile,expected_profile_updated);
 new_id:=(result->>'id')::uuid;
 IF delivery_mode='DELIVERY' AND EXISTS(SELECT 1 FROM commerce_orders WHERE id=new_id AND
  (coalesce(address->>'state','') !~ '^[A-Z]{2}$' OR (address->>'latitude')::numeric NOT BETWEEN -90 AND 90 OR (address->>'longitude')::numeric NOT BETWEEN -180 AND 180))
 THEN RAISE EXCEPTION 'Complete the delivery address' USING ERRCODE='22023'; END IF;
 IF chosen_method='PIX' AND (result->>'subtotalCents')::bigint+(CASE WHEN delivery_mode='DELIVERY' THEN coalesce(settings.delivery_fee_cents,0) ELSE 0 END)<=0 THEN RAISE EXCEPTION 'Pix amount must be positive' USING ERRCODE='22023'; END IF;
 UPDATE commerce_orders SET flow_version=3,payment_method=chosen_method,
  delivery_fee_cents=CASE WHEN delivery_mode='DELIVERY' THEN coalesce(settings.delivery_fee_cents,0) ELSE 0 END WHERE id=new_id;
 IF chosen_method='PIX' THEN
  UPDATE commerce_orders SET status='WAITING_PAYMENT',approval_kind='AUTOMATIC',reservation_expires_at=now()+interval '15 minutes',version=version+1,updated_at=now() WHERE id=new_id;
  UPDATE commerce_order_events SET status='WAITING_PAYMENT' WHERE order_id=new_id;
  INSERT INTO commerce_pix_payments(order_id,company_id,expires_at) SELECT o.id,s.company_id,o.reservation_expires_at FROM commerce_orders o JOIN stores s ON s.id=o.store_id WHERE o.id=new_id;
  INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(new_id,'WAITING_PAYMENT','Pedido criado. Conclua o pagamento para liberar o atendimento.',current_user_id());
 ELSE
  UPDATE commerce_order_events SET reason='Aguardando aprovação da loja. Nenhuma cobrança foi gerada.' WHERE order_id=new_id;
 END IF;
 RETURN commerce_order_read(new_id);
END $$;
REVOKE ALL ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) TO rastreia_runtime;

-- Bank confirmation releases AUTOMATIC orders while the store is open.
ALTER FUNCTION commerce_pix_settle(uuid,bigint,text,timestamptz) RENAME TO commerce_pix_settle_flow2;
REVOKE ALL ON FUNCTION commerce_pix_settle_flow2(uuid,bigint,text,timestamptz) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_pix_settle(requested_order uuid,bank_cents bigint,bank_e2e text,bank_paid_at timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE; actor uuid;
BEGIN
 PERFORM commerce_pix_settle_flow2(requested_order,bank_cents,bank_e2e,bank_paid_at);
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order FOR UPDATE;
 IF NOT FOUND OR ord.flow_version<2 OR ord.status<>'RECEIVED' OR ord.approved_by IS NOT NULL
  OR NOT EXISTS(SELECT 1 FROM commerce_pix_payments WHERE order_id=ord.id AND status='PAID') THEN RETURN; END IF;
 IF ord.flow_version=3 AND ord.approval_kind='AUTOMATIC' AND commerce_store_open(ord.store_id) THEN
  actor:=commerce_store_actor(ord.store_id);
  IF actor IS NOT NULL THEN
   UPDATE commerce_orders SET approved_by=actor WHERE id=ord.id AND approved_by IS NULL;
   PERFORM commerce_apply_approved_state(ord.id,'CONFIRMED','Pagamento confirmado pelo banco. Atendimento liberado automaticamente.',actor);
   PERFORM pg_notify('rastreia_operation_changed',json_build_object('reason','commerce_order_confirmed','storeId',ord.store_id,'orderId',ord.id)::text);
   RETURN;
  END IF;
 END IF;
 UPDATE commerce_orders SET approved_by=COALESCE(approved_by,commerce_store_actor(ord.store_id)) WHERE id=ord.id AND approved_by IS NULL;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,'RECEIVED','Pagamento confirmado pelo banco. A loja vai confirmar o atendimento.',NULL);
END $$;
REVOKE ALL ON FUNCTION commerce_pix_settle(uuid,bigint,text,timestamptz) FROM PUBLIC,rastreia_runtime;

-- The customer may cancel while the order has no attendance and no confirmed payment.
CREATE FUNCTION commerce_customer_cancel(requested_order uuid,change_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE; item record;
BEGIN
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order AND customer_user_id=current_user_id() AND flow_version=3 FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE='P0002'; END IF;
 IF ord.status NOT IN('RECEIVED','WAITING_PAYMENT') OR ord.delivery_id IS NOT NULL
  OR EXISTS(SELECT 1 FROM commerce_pix_payments p WHERE p.order_id=ord.id AND p.status='PAID')
 THEN RAISE EXCEPTION 'Cancel window closed' USING ERRCODE='22023'; END IF;
 IF change_reason IS NULL OR length(trim(change_reason)) NOT BETWEEN 5 AND 500 THEN RAISE EXCEPTION 'Reason required' USING ERRCODE='22023'; END IF;
 FOR item IN SELECT * FROM commerce_order_items WHERE order_id=ord.id AND stocked ORDER BY variant_id LOOP
  UPDATE commerce_inventory_balances SET reserved=reserved-item.quantity,version=version+1,updated_at=now() WHERE variant_id=item.variant_id;
 END LOOP;
 UPDATE commerce_orders SET status='CANCELLED',version=version+1,updated_at=now() WHERE id=ord.id;
 UPDATE commerce_pix_payments SET status=CASE WHEN status='REVIEW_REQUIRED' THEN status ELSE 'EXPIRED' END WHERE order_id=ord.id AND paid_at IS NULL;
 UPDATE commerce_pix_payments SET refund_required=true WHERE order_id=ord.id AND paid_at IS NOT NULL;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,'CANCELLED',trim(change_reason),current_user_id());
 RETURN commerce_order_read(ord.id);
END $$;
REVOKE ALL ON FUNCTION commerce_customer_cancel(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_customer_cancel(uuid,text) TO rastreia_runtime;

-- The store refunds outside the app and clears the marker after paying the customer back.
CREATE FUNCTION commerce_refund_mark(requested_order uuid,requested_store uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE;
BEGIN
 IF NOT commerce_manage_store(requested_store) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||requested_store::text));
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order AND store_id=requested_store FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE='P0002'; END IF;
 IF NOT EXISTS(SELECT 1 FROM commerce_pix_payments WHERE order_id=ord.id AND refund_required) THEN RAISE EXCEPTION 'No pending refund' USING ERRCODE='22023'; END IF;
 UPDATE commerce_pix_payments SET refund_required=false WHERE order_id=ord.id AND refund_required;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,ord.status,'Devolução registrada pela loja após o reembolso ao cliente.',current_user_id());
 RETURN commerce_order_read(ord.id);
END $$;
REVOKE ALL ON FUNCTION commerce_refund_mark(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_refund_mark(uuid,uuid) TO rastreia_runtime;

-- The offer still applies inside the checkout transaction; pay-first orders are WAITING_PAYMENT/flow 3.
ALTER FUNCTION retention_apply(uuid,uuid,bigint) RENAME TO retention_apply_flow2;
REVOKE ALL ON FUNCTION retention_apply_flow2(uuid,uuid,bigint) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION retention_apply(requested_offer uuid,requested_order uuid,expected_discount bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE f retention_offers%ROWTYPE; o commerce_orders%ROWTYPE; discount bigint;
BEGIN
 SELECT * INTO o FROM commerce_orders WHERE id=requested_order AND customer_user_id=current_user_id() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order unavailable' USING ERRCODE='P0002'; END IF;
 SELECT * INTO f FROM retention_offers WHERE id=requested_offer AND user_id=current_user_id() AND store_id=o.store_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Offer unavailable' USING ERRCODE='P0002'; END IF;
 IF f.order_id=o.id THEN RETURN commerce_order_read(o.id); END IF;
 IF f.order_id IS NOT NULL OR f.expires_at<=clock_timestamp() OR o.status NOT IN('RECEIVED','WAITING_PAYMENT') OR o.flow_version<2
 OR NOT EXISTS(SELECT 1 FROM commerce_orders WHERE id=o.id AND xmin::text=(txid_current()%4294967296)::text)
 OR EXISTS(SELECT 1 FROM retention_offers WHERE order_id=o.id) THEN RAISE EXCEPTION 'Offer unavailable' USING ERRCODE='40001'; END IF;
 SELECT round(min(i.unit_price_cents)::numeric*f.percent/100)::bigint INTO discount FROM commerce_order_items i
 JOIN commerce_variants v ON v.id=i.variant_id WHERE i.order_id=o.id AND v.product_id=f.product_id;
 IF discount IS NULL OR discount<=0 OR discount IS DISTINCT FROM expected_discount OR discount>o.subtotal_cents
 OR (o.payment_method='PIX' AND o.subtotal_cents+o.delivery_fee_cents-discount<=0)
 THEN RAISE EXCEPTION 'Review offer' USING ERRCODE='22023'; END IF;
 UPDATE commerce_orders SET subtotal_cents=subtotal_cents-discount WHERE id=o.id;
 UPDATE retention_offers SET order_id=o.id,discount_cents=discount WHERE id=f.id;
 INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(o.id,o.status,'Oferta aplicada em uma unidade de '||f.product_name||': desconto de R$ '||replace(to_char(discount/100.0,'FM999999990.00'),'.',','),current_user_id());
 RETURN commerce_order_read(o.id);
END $$;
REVOKE ALL ON FUNCTION retention_apply(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retention_apply(uuid,uuid,bigint) TO rastreia_runtime;

ALTER FUNCTION commerce_order_transition(uuid,uuid,integer,text,text) RENAME TO commerce_order_transition_paid_first;
REVOKE ALL ON FUNCTION commerce_order_transition_paid_first(uuid,uuid,integer,text,text) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_order_transition(requested_order uuid,requested_store uuid,expected_version integer,next_status text,change_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE ord commerce_orders%ROWTYPE;
BEGIN
 IF NOT commerce_manage_store(requested_store) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||requested_store::text));
 PERFORM commerce_expire_store_orders(requested_store);
 SELECT * INTO ord FROM commerce_orders WHERE id=requested_order AND store_id=requested_store AND tenant_id=current_tenant_id() FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Order not found' USING ERRCODE='P0002'; END IF;
 IF ord.flow_version<3 THEN RETURN commerce_order_transition_paid_first(requested_order,requested_store,expected_version,next_status,change_reason); END IF;
 IF ord.status='EXPIRED' THEN RETURN commerce_order_read(ord.id); END IF;
 IF expected_version IS NULL OR expected_version<>ord.version THEN RAISE EXCEPTION 'Order changed' USING ERRCODE='40001'; END IF;
 IF next_status IS NULL OR NOT (
  (ord.status='RECEIVED' AND next_status IN('CONFIRMED','CANCELLED')) OR
  (ord.status='WAITING_PAYMENT' AND next_status='CANCELLED') OR
  (ord.status='CONFIRMED' AND ord.fulfillment='PICKUP' AND next_status IN('READY_PICKUP','CANCELLED')) OR
  (ord.status='READY_PICKUP' AND ord.fulfillment='PICKUP' AND next_status IN('COMPLETED','CANCELLED')) OR
  (ord.status='CONFIRMED' AND ord.delivery_id IS NULL AND next_status='CANCELLED'))
 THEN RAISE EXCEPTION 'Use the delivery operation for linked orders' USING ERRCODE='22023'; END IF;
 IF next_status='CANCELLED' AND (change_reason IS NULL OR length(trim(change_reason)) NOT BETWEEN 5 AND 500) THEN RAISE EXCEPTION 'Reason required' USING ERRCODE='22023'; END IF;
 IF ord.status='RECEIVED' AND next_status='CONFIRMED' THEN
  UPDATE commerce_orders SET approved_by=current_user_id() WHERE id=ord.id;
  IF ord.payment_method='PIX' AND NOT EXISTS(SELECT 1 FROM commerce_pix_payments WHERE order_id=ord.id) THEN
   UPDATE commerce_orders SET status='WAITING_PAYMENT',reservation_expires_at=now()+interval '15 minutes',version=version+1,updated_at=now() WHERE id=ord.id;
   INSERT INTO commerce_pix_payments(order_id,company_id,expires_at) SELECT o.id,s.company_id,o.reservation_expires_at FROM commerce_orders o JOIN stores s ON s.id=o.store_id WHERE o.id=ord.id;
   INSERT INTO commerce_order_events(order_id,status,reason,actor_user_id) VALUES(ord.id,'WAITING_PAYMENT','Loja aprovou. Pague o Pix em até 15 minutos para liberar o atendimento.',current_user_id());
   RETURN commerce_order_read(ord.id);
  END IF;
 END IF;
 PERFORM commerce_apply_approved_state(ord.id,next_status,CASE WHEN next_status='CONFIRMED' THEN
  CASE WHEN EXISTS(SELECT 1 FROM commerce_pix_payments WHERE order_id=ord.id AND status='PAID') THEN 'Pagamento confirmado pelo banco. Atendimento liberado pela loja.'
   WHEN ord.payment_method='PIX' THEN 'Aprovado. Pague o Pix para liberar o atendimento.'
   ELSE 'Aprovado. Cartão a cobrar na maquininha na entrega ou retirada.' END
  WHEN next_status='READY_PICKUP' THEN 'Pedido pronto para retirada na loja.'
  WHEN next_status='COMPLETED' THEN 'Retirada confirmada pela loja.'
  ELSE trim(change_reason) END,current_user_id());
 RETURN commerce_order_read(ord.id);
END $$;
REVOKE ALL ON FUNCTION commerce_order_transition(uuid,uuid,integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_order_transition(uuid,uuid,integer,text,text) TO rastreia_runtime;

ALTER FUNCTION commerce_order_read(uuid) RENAME TO commerce_order_read_before_paid_first;
REVOKE ALL ON FUNCTION commerce_order_read_before_paid_first(uuid) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_order_read(requested_order uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT commerce_order_read_before_paid_first(o.id)||jsonb_build_object('approvalKind',o.approval_kind,
  'canCancel',o.flow_version=3 AND o.customer_user_id=current_user_id() AND o.status IN('RECEIVED','WAITING_PAYMENT') AND o.delivery_id IS NULL)
 FROM commerce_orders o WHERE o.id=requested_order AND (o.customer_user_id=current_user_id() OR (o.tenant_id=current_tenant_id() AND commerce_manage_store(o.store_id)))
$$;
REVOKE ALL ON FUNCTION commerce_order_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_order_read(uuid) TO rastreia_runtime;
