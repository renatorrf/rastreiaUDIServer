-- One note for the whole order, written by the customer at checkout, and item
-- observations opened to every kind of store (they used to be food-only).
ALTER TABLE commerce_orders ADD COLUMN customer_notes text NOT NULL DEFAULT '' CHECK(char_length(customer_notes)<=500);

-- Stores may still turn item observations off per product; new products start with them on.
ALTER TABLE commerce_products ALTER COLUMN accepts_notes SET DEFAULT true;
UPDATE commerce_products SET accepts_notes=true WHERE accepts_notes=false;

-- The order now carries the customer's note. Same body as 0081, with one more parameter.
ALTER FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) RENAME TO commerce_checkout_for_approval_flow4;
REVOKE ALL ON FUNCTION commerce_checkout_for_approval_flow4(uuid,text,integer,text,text,uuid,timestamptz,integer,text) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_checkout_for_approval(requested_cart uuid,owner_hash text,expected_version integer,payload_hash text,delivery_mode text,expected_profile uuid,expected_profile_updated timestamptz,payment_version integer,chosen_method text,requested_note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE cart commerce_guest_carts%ROWTYPE; settings commerce_payment_settings%ROWTYPE; result jsonb; new_id uuid; total bigint;
BEGIN
 IF char_length(coalesce(requested_note,''))>500 THEN RAISE EXCEPTION 'Order note too long' USING ERRCODE='22023'; END IF;
 SELECT * INTO cart FROM commerce_guest_carts WHERE id=requested_cart AND token_hash=owner_hash FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Cart not found' USING ERRCODE='P0002'; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commerce-orders:'||cart.store_id::text));
 -- A repeated request returns the order as first created; the note is part of the request hash.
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
 UPDATE commerce_orders SET customer_notes=trim(coalesce(requested_note,'')) WHERE id=new_id;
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
REVOKE ALL ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text,text) TO rastreia_runtime;

-- Every reader of an order sees the note; the visibility rule stays in the previous function.
ALTER FUNCTION commerce_order_read(uuid) RENAME TO commerce_order_read_before_notes;
REVOKE ALL ON FUNCTION commerce_order_read_before_notes(uuid) FROM PUBLIC,rastreia_runtime;
CREATE FUNCTION commerce_order_read(requested_order uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT commerce_order_read_before_notes(o.id)||jsonb_build_object('customerNotes',o.customer_notes) FROM commerce_orders o WHERE o.id=requested_order
$$;
REVOKE ALL ON FUNCTION commerce_order_read(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_order_read(uuid) TO rastreia_runtime;
