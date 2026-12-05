SET LOCAL search_path TO rastreia, public;

-- Customer-owned address book. The runtime role reaches it only through the
-- functions below, which always scope by the authenticated identity.
CREATE TABLE customer_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 40),
  recipient_name text NOT NULL CHECK (char_length(recipient_name) BETWEEN 2 AND 160),
  address_line text NOT NULL CHECK (char_length(address_line) BETWEEN 3 AND 240),
  address_number text NOT NULL DEFAULT '' CHECK (char_length(address_number) <= 30),
  complement text CHECK (char_length(complement) <= 120),
  neighborhood text NOT NULL DEFAULT '' CHECK (char_length(neighborhood) <= 120),
  city text NOT NULL CHECK (char_length(city) BETWEEN 2 AND 120),
  state char(2) NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  postal_code text NOT NULL DEFAULT '' CHECK (char_length(postal_code) <= 12),
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_addresses_user ON customer_addresses (user_id, updated_at DESC);
CREATE TRIGGER customer_addresses_touch_updated_at BEFORE UPDATE ON customer_addresses
  FOR EACH ROW EXECUTE PROCEDURE touch_updated_at();
ALTER TABLE customer_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_addresses FORCE ROW LEVEL SECURITY;
REVOKE ALL ON customer_addresses FROM PUBLIC, rastreia_runtime;

CREATE FUNCTION customer_address_read(requested_address uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT jsonb_build_object('id',a.id,'label',a.label,'recipientName',a.recipient_name,'addressLine',a.address_line,
  'addressNumber',a.address_number,'complement',a.complement,'neighborhood',a.neighborhood,'city',a.city,'state',a.state,
  'postalCode',a.postal_code,'latitude',a.latitude,'longitude',a.longitude,'isDefault',a.is_default,'updatedAt',a.updated_at)
 FROM customer_addresses a WHERE a.id=requested_address AND a.user_id=current_user_id()
$$;

CREATE FUNCTION customer_address_list() RETURNS SETOF jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT customer_address_read(a.id) FROM customer_addresses a WHERE a.user_id=current_user_id()
 ORDER BY a.is_default DESC,a.updated_at DESC,a.id LIMIT 10
$$;

-- Upsert. Parameters never share names with columns of the tables being written.
CREATE FUNCTION customer_address_save(requested_address uuid,new_label text,new_recipient text,new_line text,new_number text,
 new_complement text,new_neighborhood text,new_city text,new_state text,new_postal text,new_latitude double precision,new_longitude double precision,make_default boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE owner uuid:=current_user_id(); target uuid:=requested_address; first boolean;
BEGIN
 IF owner IS NULL THEN RAISE EXCEPTION 'Customer login required' USING ERRCODE='42501'; END IF;
 new_label:=trim(coalesce(new_label,''));new_recipient:=trim(coalesce(new_recipient,''));new_line:=trim(coalesce(new_line,''));new_number:=trim(coalesce(new_number,''));
 new_complement:=nullif(trim(coalesce(new_complement,'')),'');new_neighborhood:=trim(coalesce(new_neighborhood,''));new_city:=trim(coalesce(new_city,''));
 new_state:=upper(trim(coalesce(new_state,'')));new_postal:=trim(coalesce(new_postal,''));
 IF char_length(new_label)>40 OR char_length(new_recipient) NOT BETWEEN 2 AND 160 OR char_length(new_line) NOT BETWEEN 3 AND 240
  OR char_length(new_number) NOT BETWEEN 1 AND 30 OR char_length(new_complement)>120 OR char_length(new_neighborhood)>120
  OR char_length(new_city) NOT BETWEEN 2 AND 120 OR new_state !~ '^[A-Z]{2}$' OR char_length(new_postal)>12
  OR new_latitude IS NULL OR new_longitude IS NULL OR new_latitude NOT BETWEEN -90 AND 90 OR new_longitude NOT BETWEEN -180 AND 180
 THEN RAISE EXCEPTION 'Invalid address' USING ERRCODE='22023'; END IF;
 IF target IS NULL THEN
  IF (SELECT count(*) FROM customer_addresses WHERE user_id=owner)>=10 THEN RAISE EXCEPTION 'Address limit' USING ERRCODE='54000'; END IF;
  first:=NOT EXISTS(SELECT 1 FROM customer_addresses WHERE user_id=owner);
  INSERT INTO customer_addresses(user_id,label,recipient_name,address_line,address_number,complement,neighborhood,city,state,postal_code,latitude,longitude,is_default)
  VALUES(owner,new_label,new_recipient,new_line,new_number,new_complement,new_neighborhood,new_city,new_state,new_postal,new_latitude,new_longitude,first)
  RETURNING id INTO target;
 ELSE
  UPDATE customer_addresses SET label=new_label,recipient_name=new_recipient,address_line=new_line,address_number=new_number,complement=new_complement,
   neighborhood=new_neighborhood,city=new_city,state=new_state,postal_code=new_postal,latitude=new_latitude,longitude=new_longitude
  WHERE id=target AND user_id=owner;
  IF NOT FOUND THEN RAISE EXCEPTION 'Address not found' USING ERRCODE='P0002'; END IF;
 END IF;
 IF make_default OR first THEN UPDATE customer_addresses SET is_default=(id=target) WHERE user_id=owner; END IF;
 RETURN customer_address_read(target);
END $$;

CREATE FUNCTION customer_address_delete(requested_address uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE owner uuid:=current_user_id();
BEGIN
 IF owner IS NULL THEN RAISE EXCEPTION 'Customer login required' USING ERRCODE='42501'; END IF;
 DELETE FROM customer_addresses WHERE id=requested_address AND user_id=owner;
 RETURN FOUND;
END $$;

-- Public self-service registration. Creates the account, the tenant-local profile of the
-- store the customer came from and the first saved address. Returns NULL when the phone
-- already has an account: a public route must never take over or reset an existing one.
CREATE FUNCTION customer_self_register(requested_slug text,given_name text,surname text,phone text,secret_hash text,
 address_label text,street_line text,house_number text,extra text,district text,town text,state_code text,postal text,
 point_latitude double precision,point_longitude double precision)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE tenant uuid; account uuid;
BEGIN
 given_name:=trim(coalesce(given_name,''));surname:=trim(coalesce(surname,''));phone:=replace(coalesce(phone,''),' ','');
 address_label:=trim(coalesce(address_label,''));street_line:=trim(coalesce(street_line,''));house_number:=trim(coalesce(house_number,''));
 extra:=nullif(trim(coalesce(extra,'')),'');district:=trim(coalesce(district,''));town:=trim(coalesce(town,''));
 state_code:=upper(trim(coalesce(state_code,'')));postal:=trim(coalesce(postal,''));
 IF phone !~ '^[1-9][0-9]{9,10}$' OR char_length(given_name) NOT BETWEEN 2 AND 80 OR char_length(surname)>120
  OR secret_hash IS NULL OR secret_hash=''
 THEN RAISE EXCEPTION 'Invalid registration' USING ERRCODE='22023'; END IF;
 IF char_length(address_label)>40 OR char_length(street_line) NOT BETWEEN 3 AND 240 OR char_length(house_number) NOT BETWEEN 1 AND 30
  OR char_length(extra)>120 OR char_length(district)>120 OR char_length(town) NOT BETWEEN 2 AND 120 OR state_code !~ '^[A-Z]{2}$'
  OR char_length(postal)>12 OR point_latitude IS NULL OR point_longitude IS NULL
  OR point_latitude NOT BETWEEN -90 AND 90 OR point_longitude NOT BETWEEN -180 AND 180
 THEN RAISE EXCEPTION 'Invalid address' USING ERRCODE='22023'; END IF;
 SELECT f.tenant_id INTO tenant FROM commerce_storefronts f
  WHERE f.slug=requested_slug AND commerce_public_store(f.slug) IS NOT NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Store unavailable' USING ERRCODE='P0002'; END IF;
 -- Serializes first activation across tenants for the same phone.
 PERFORM pg_advisory_xact_lock(hashtext('customer-phone:' || phone));
 IF EXISTS(SELECT 1 FROM users WHERE customer_login_phone=phone)
  OR EXISTS(SELECT 1 FROM customer_profiles WHERE tenant_id=tenant AND whatsapp_normalized=phone AND status='ACTIVE' AND user_id IS NOT NULL)
 THEN RETURN NULL; END IF;
 account:=gen_random_uuid();
 INSERT INTO users(id,name,email,customer_login_phone,password_hash,must_change_password)
 VALUES(account,left(trim(given_name || ' ' || surname),160),NULL,phone,secret_hash,false);
 -- A contact typed earlier by the store is claimed by its owner; consent starts now.
 INSERT INTO customer_profiles(tenant_id,user_id,first_name,last_name,whatsapp,whatsapp_normalized,address_line,address_number,complement,
  neighborhood,city,state,postal_code,latitude,longitude,consent_at)
 VALUES(tenant,account,given_name,surname,phone,phone,street_line,house_number,extra,district,town,state_code,postal,point_latitude,point_longitude,now())
 ON CONFLICT(tenant_id,whatsapp_normalized) DO UPDATE SET user_id=EXCLUDED.user_id,consent_at=now(),
  first_name=EXCLUDED.first_name,last_name=EXCLUDED.last_name
 WHERE customer_profiles.status='ACTIVE' AND customer_profiles.user_id IS NULL;
 INSERT INTO customer_addresses(user_id,label,recipient_name,address_line,address_number,complement,neighborhood,city,state,postal_code,latitude,longitude,is_default)
 VALUES(account,address_label,left(trim(given_name || ' ' || surname),160),street_line,house_number,extra,district,town,state_code,postal,point_latitude,point_longitude,true);
 RETURN account;
END $$;

-- Prefers the profile of the store the cart belongs to; falls back to the latest profile
-- of the same identity, so a customer with an account in another store can still check out.
CREATE FUNCTION customer_commerce_checkout_profile(requested_cart uuid,owner_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE cart_tenant uuid; profile customer_profiles%ROWTYPE;
BEGIN
 IF current_user_id() IS NULL THEN RAISE EXCEPTION 'Customer login required' USING ERRCODE='42501'; END IF;
 SELECT c.tenant_id INTO cart_tenant FROM commerce_guest_carts c WHERE c.id=requested_cart AND c.token_hash=owner_hash;
 IF NOT FOUND THEN RAISE EXCEPTION 'Cart not found' USING ERRCODE='P0002'; END IF;
 SELECT p.* INTO profile FROM customer_profiles p WHERE p.user_id=current_user_id() AND p.status='ACTIVE'
 ORDER BY (p.tenant_id=cart_tenant) DESC,p.updated_at DESC,p.id LIMIT 1;
 IF NOT FOUND THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('profileId',profile.id,'profileVersion',profile.updated_at::text,'name',trim(profile.first_name || ' ' || profile.last_name),
  'whatsapp',profile.whatsapp_normalized,'addressLine',profile.address_line,'addressNumber',profile.address_number,'complement',profile.complement,
  'neighborhood',profile.neighborhood,'city',profile.city,'state',profile.state,'postalCode',profile.postal_code,
  'addressComplete',trim(profile.address_line)<>'' AND trim(profile.address_number)<>'' AND trim(profile.city)<>'');
END $$;

-- Copies a saved address into the tenant-local profile used by checkout. The profile is
-- created when the customer already has an account but never bought from this store.
CREATE FUNCTION customer_commerce_checkout_address(requested_cart uuid,owner_hash text,requested_address uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE cart_tenant uuid; chosen customer_addresses%ROWTYPE; base customer_profiles%ROWTYPE;
BEGIN
 IF current_user_id() IS NULL THEN RAISE EXCEPTION 'Customer login required' USING ERRCODE='42501'; END IF;
 SELECT c.tenant_id INTO cart_tenant FROM commerce_guest_carts c WHERE c.id=requested_cart AND c.token_hash=owner_hash;
 IF NOT FOUND THEN RAISE EXCEPTION 'Cart not found' USING ERRCODE='P0002'; END IF;
 SELECT a.* INTO chosen FROM customer_addresses a WHERE a.id=requested_address AND a.user_id=current_user_id();
 IF NOT FOUND THEN RAISE EXCEPTION 'Address not found' USING ERRCODE='P0002'; END IF;
 SELECT p.* INTO base FROM customer_profiles p WHERE p.user_id=current_user_id() AND p.status='ACTIVE' ORDER BY p.updated_at DESC,p.id LIMIT 1;
 IF NOT FOUND THEN RAISE EXCEPTION 'Customer profile required' USING ERRCODE='42501'; END IF;
 INSERT INTO customer_profiles(tenant_id,user_id,first_name,last_name,whatsapp,whatsapp_normalized,address_line,address_number,complement,
  neighborhood,city,state,postal_code,latitude,longitude,consent_at)
 VALUES(cart_tenant,current_user_id(),base.first_name,base.last_name,base.whatsapp,base.whatsapp_normalized,chosen.address_line,chosen.address_number,
  chosen.complement,chosen.neighborhood,chosen.city,chosen.state,chosen.postal_code,chosen.latitude,chosen.longitude,now())
 ON CONFLICT(tenant_id,whatsapp_normalized) DO UPDATE SET address_line=EXCLUDED.address_line,address_number=EXCLUDED.address_number,
  complement=EXCLUDED.complement,neighborhood=EXCLUDED.neighborhood,city=EXCLUDED.city,state=EXCLUDED.state,postal_code=EXCLUDED.postal_code,
  latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,user_id=current_user_id(),consent_at=coalesce(customer_profiles.consent_at,now())
 WHERE customer_profiles.status='ACTIVE' AND (customer_profiles.user_id IS NULL OR customer_profiles.user_id=current_user_id());
 IF NOT FOUND THEN RAISE EXCEPTION 'Customer profile required' USING ERRCODE='42501'; END IF;
 RETURN customer_commerce_checkout_profile(requested_cart,owner_hash);
END $$;

REVOKE ALL ON FUNCTION customer_address_read(uuid),customer_address_list(),customer_address_delete(uuid),
 customer_commerce_checkout_profile(uuid,text),customer_commerce_checkout_address(uuid,text,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION customer_address_save(uuid,text,text,text,text,text,text,text,text,text,double precision,double precision,boolean),
 customer_self_register(text,text,text,text,text,text,text,text,text,text,text,text,text,double precision,double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_address_read(uuid),customer_address_list(),customer_address_delete(uuid),
 customer_commerce_checkout_profile(uuid,text),customer_commerce_checkout_address(uuid,text,uuid),
 customer_address_save(uuid,text,text,text,text,text,text,text,text,text,double precision,double precision,boolean),
 customer_self_register(text,text,text,text,text,text,text,text,text,text,text,text,text,double precision,double precision) TO rastreia_runtime;
