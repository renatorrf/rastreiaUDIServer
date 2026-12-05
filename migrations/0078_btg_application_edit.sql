SET LOCAL search_path=rastreia,public;
ALTER TABLE btg_platform_applications ADD COLUMN version integer NOT NULL DEFAULT 1;
CREATE POLICY btg_apps_master_edit ON btg_platform_applications FOR UPDATE USING(is_master()) WITH CHECK(is_master());
GRANT UPDATE(name,mode,client_id,secrets_encrypted,webhook_id,version) ON btg_platform_applications TO rastreia_runtime;
