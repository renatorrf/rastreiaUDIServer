-- Ponte para a API publicada antes da 0086: ela ainda chama o fechamento com nove argumentos,
-- e a 0086 renomeou essa função. A assinatura antiga continua existindo e só encaminha para a
-- função atual, sem observação. Pode ser removida quando a API que envia a observação estiver
-- publicada (basta um DROP FUNCTION desta sobrecarga em migration própria).
CREATE FUNCTION commerce_checkout_for_approval(requested_cart uuid,owner_hash text,expected_version integer,payload_hash text,delivery_mode text,expected_profile uuid,expected_profile_updated timestamptz,payment_version integer,chosen_method text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT commerce_checkout_for_approval(requested_cart,owner_hash,expected_version,payload_hash,delivery_mode,expected_profile,expected_profile_updated,payment_version,chosen_method,NULL::text)
$$;
REVOKE ALL ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce_checkout_for_approval(uuid,text,integer,text,text,uuid,timestamptz,integer,text) TO rastreia_runtime;
