SET LOCAL search_path=rastreia,public;

-- Receiving account of the platform itself, used only for charging tenants (invoices).
-- One row. Tokens belong to the platform's own BTG company, never to a tenant.
CREATE TABLE btg_platform_receivers (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 application_id uuid NOT NULL REFERENCES btg_platform_applications(id),
 tax_id_encrypted text NOT NULL,
 pix_key text NOT NULL,
 enabled boolean NOT NULL DEFAULT true,
 tokens_encrypted text,
 expires_at timestamptz,
 -- Application version the tokens were granted for; an edited application requires a new authorization.
 application_version integer,
 version integer NOT NULL DEFAULT 1,
 authorized_at timestamptz,
 updated_by uuid REFERENCES platform_admins(id),
 updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE btg_platform_receivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE btg_platform_receivers FORCE ROW LEVEL SECURITY;
CREATE POLICY btg_receiver_master ON btg_platform_receivers USING(is_master());
GRANT SELECT ON btg_platform_receivers TO rastreia_runtime;

-- Short-lived authorization of the receiver, consumed by the OAuth callback, which has no session.
CREATE TABLE btg_platform_authorization_sessions (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 admin_id uuid NOT NULL REFERENCES platform_admins(id),
 application_id uuid NOT NULL REFERENCES btg_platform_applications(id),
 state_hash text NOT NULL,
 browser_hash text,
 expires_at timestamptz NOT NULL,
 consumed_at timestamptz
);
ALTER TABLE btg_platform_authorization_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE btg_platform_authorization_sessions FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_save(p_application uuid,p_tax_encrypted text,p_pix_key text,p_enabled boolean)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN
 IF NOT is_master() THEN RAISE EXCEPTION 'BTG_RECEIVER_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM btg_platform_applications WHERE id=p_application AND mode='production') THEN
  RAISE EXCEPTION 'BTG_RECEIVER_PRODUCTION_APPLICATION_REQUIRED' USING ERRCODE='P0002';
 END IF;
 -- Any change invalidates the previous authorization: tokens never survive an account change.
 INSERT INTO btg_platform_receivers(singleton,application_id,tax_id_encrypted,pix_key,enabled,updated_by)
  VALUES(true,p_application,p_tax_encrypted,p_pix_key,p_enabled,current_platform_admin_id())
  ON CONFLICT(singleton) DO UPDATE SET application_id=EXCLUDED.application_id,tax_id_encrypted=EXCLUDED.tax_id_encrypted,
   pix_key=EXCLUDED.pix_key,enabled=EXCLUDED.enabled,tokens_encrypted=NULL,expires_at=NULL,application_version=NULL,
   authorized_at=NULL,version=btg_platform_receivers.version+1,updated_by=EXCLUDED.updated_by,updated_at=now();
 RETURN (SELECT version FROM btg_platform_receivers);
END $$;

-- Fixed application, read without a session (callback) or by the worker.
CREATE OR REPLACE FUNCTION rastreia.btg_receiver_application(p_application uuid)
RETURNS TABLE(client_id text,secrets_encrypted text,application_version integer,mode text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT app.client_id,app.secrets_encrypted,app.version,app.mode FROM btg_platform_applications app WHERE app.id=p_application
$$;

-- Receiver locked for the surrounding transaction (token refresh serialization).
CREATE OR REPLACE FUNCTION rastreia.btg_receiver_credentials()
RETURNS TABLE(client_id text,secrets_encrypted text,application_version integer,token_application_version integer,enabled boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT app.client_id,app.secrets_encrypted,app.version,receiver.application_version,receiver.enabled
 FROM btg_platform_receivers receiver JOIN btg_platform_applications app ON app.id=receiver.application_id
 WHERE receiver.tokens_encrypted IS NOT NULL
 FOR UPDATE OF receiver
$$;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_identity()
RETURNS TABLE(tax_id_encrypted text,pix_key text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT receiver.tax_id_encrypted,receiver.pix_key FROM btg_platform_receivers receiver
$$;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_tokens()
RETURNS TABLE(tokens_encrypted text,expires_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT receiver.tokens_encrypted,receiver.expires_at FROM btg_platform_receivers receiver WHERE receiver.enabled
$$;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_update_tokens(p_tokens text,p_expires timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 UPDATE btg_platform_receivers SET tokens_encrypted=p_tokens,expires_at=p_expires,updated_at=now()
$$;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_authorization_begin(p_application uuid,p_state_hash text,p_browser_hash text,p_expires timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN
 IF NOT is_master() THEN RAISE EXCEPTION 'BTG_RECEIVER_FORBIDDEN' USING ERRCODE='42501'; END IF;
 IF NOT EXISTS(SELECT 1 FROM btg_platform_receivers WHERE application_id=p_application AND enabled) THEN RETURN false; END IF;
 INSERT INTO btg_platform_authorization_sessions(singleton,admin_id,application_id,state_hash,browser_hash,expires_at)
  VALUES(true,current_platform_admin_id(),p_application,p_state_hash,p_browser_hash,p_expires)
  ON CONFLICT(singleton) DO UPDATE SET admin_id=EXCLUDED.admin_id,application_id=EXCLUDED.application_id,
   state_hash=EXCLUDED.state_hash,browser_hash=EXCLUDED.browser_hash,expires_at=EXCLUDED.expires_at,consumed_at=NULL;
 RETURN true;
END $$;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_authorization_consume(p_state_hash text,p_browser_hash text)
RETURNS TABLE(taken_admin uuid,taken_application uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE session_admin uuid;session_application uuid;
BEGIN
 UPDATE btg_platform_authorization_sessions SET consumed_at=now()
 WHERE state_hash=p_state_hash AND browser_hash=p_browser_hash AND consumed_at IS NULL AND expires_at>now()
   AND EXISTS(SELECT 1 FROM platform_admins admin WHERE admin.id=btg_platform_authorization_sessions.admin_id AND admin.status='ACTIVE')
 RETURNING admin_id,application_id INTO session_admin,session_application;
 IF NOT FOUND THEN RETURN; END IF;
 RETURN QUERY SELECT session_admin,session_application;
END $$;

CREATE OR REPLACE FUNCTION rastreia.btg_receiver_authorization_save(p_state_hash text,p_tokens text,p_expires timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM btg_platform_authorization_sessions session
  JOIN platform_admins admin ON admin.id=session.admin_id AND admin.status='ACTIVE'
  JOIN btg_platform_receivers receiver ON receiver.application_id=session.application_id AND receiver.enabled
  WHERE session.state_hash=p_state_hash AND session.consumed_at IS NOT NULL AND session.expires_at>now()) THEN RETURN false; END IF;
 UPDATE btg_platform_receivers receiver SET tokens_encrypted=p_tokens,expires_at=p_expires,authorized_at=now(),
  application_version=(SELECT app.version FROM btg_platform_applications app WHERE app.id=receiver.application_id),
  updated_by=(SELECT admin_id FROM btg_platform_authorization_sessions WHERE state_hash=p_state_hash),updated_at=now();
 RETURN true;
END $$;

DO $$ DECLARE signature text; BEGIN
 FOREACH signature IN ARRAY ARRAY[
  'btg_receiver_save(uuid,text,text,boolean)','btg_receiver_application(uuid)','btg_receiver_credentials()',
  'btg_receiver_identity()','btg_receiver_tokens()','btg_receiver_update_tokens(text,timestamptz)',
  'btg_receiver_authorization_begin(uuid,text,text,timestamptz)','btg_receiver_authorization_consume(text,text)',
  'btg_receiver_authorization_save(text,text,timestamptz)'] LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION rastreia.%s FROM PUBLIC',signature);
  EXECUTE format('GRANT EXECUTE ON FUNCTION rastreia.%s TO rastreia_runtime',signature);
 END LOOP;
END $$;
