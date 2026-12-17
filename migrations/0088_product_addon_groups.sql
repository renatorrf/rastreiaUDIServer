SET LOCAL search_path TO rastreia,public;

-- Grupos de adicionais: um produto pode se vincular a até três categorias de adicionais
-- (ex.: Sucos -> Sabores + Tamanhos). Cada categoria vinculada vira uma escolha única e
-- obrigatória; a combinação escolhida continua sendo uma variante vendável gerada pelo
-- banco, então carrinho, checkout e pedidos não mudam.

CREATE TABLE commerce_product_addon_categories(
 product_id uuid NOT NULL,
 category_id uuid NOT NULL,
 tenant_id uuid NOT NULL,
 store_id uuid NOT NULL,
 position smallint NOT NULL CHECK(position BETWEEN 0 AND 2),
 PRIMARY KEY(product_id,category_id),
 FOREIGN KEY(product_id,tenant_id,store_id) REFERENCES commerce_products(id,tenant_id,store_id) ON DELETE CASCADE,
 FOREIGN KEY(category_id,tenant_id,store_id) REFERENCES commerce_categories(id,tenant_id,store_id),
 UNIQUE(product_id,position)
);
CREATE INDEX commerce_product_addon_categories_category ON commerce_product_addon_categories(category_id);
ALTER TABLE commerce_product_addon_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce_product_addon_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY commerce_product_addon_categories_manager ON commerce_product_addon_categories
 USING(tenant_id=current_tenant_id() AND commerce_manage_store(store_id))
 WITH CHECK(tenant_id=current_tenant_id() AND commerce_manage_store(store_id));
GRANT SELECT,INSERT,UPDATE,DELETE ON commerce_product_addon_categories TO rastreia_runtime;

-- Vínculos que já existiam na coluna única viram o primeiro vínculo da lista.
INSERT INTO commerce_product_addon_categories(product_id,category_id,tenant_id,store_id,position)
SELECT id,addon_category_id,tenant_id,store_id,0 FROM commerce_products WHERE addon_category_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- Adicionais também em item controlado por estoque (antes: só produção sob encomenda).
DO $$ DECLARE constraint_name text; BEGIN
 SELECT conname INTO constraint_name FROM pg_constraint
  WHERE conrelid='commerce_products'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%stock_mode%';
 IF constraint_name IS NOT NULL THEN
  EXECUTE 'ALTER TABLE commerce_products DROP CONSTRAINT '||constraint_name;
 END IF;
END $$;

-- A coluna antiga commerce_products.addon_category_id continua existindo como espelho da
-- primeira categoria: a API publicada antes desta migration lê e escreve nela. Este gatilho
-- mantém o espelho sincronizado com a tabela de vínculos.
CREATE FUNCTION commerce_sync_addon_links() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN
 -- Marca a própria escrita do espelho: o gatilho de geração não deve reconciliar
 -- vínculos numa cascata que o próprio espelho iniciou (gatilhos AFTER de fim de comando).
 PERFORM set_config('app.addon_links_sync','on',true);
 UPDATE commerce_products SET addon_category_id=(
   SELECT category_id FROM commerce_product_addon_categories WHERE product_id=COALESCE(NEW.product_id,OLD.product_id)
   ORDER BY position,category_id LIMIT 1)
 WHERE id=COALESCE(NEW.product_id,OLD.product_id);
 PERFORM set_config('app.addon_links_sync','off',true);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION commerce_sync_addon_links() FROM PUBLIC;
CREATE TRIGGER commerce_product_addon_links AFTER INSERT OR UPDATE OR DELETE ON commerce_product_addon_categories
 FOR EACH ROW EXECUTE PROCEDURE commerce_sync_addon_links();

-- Geração de variantes. A versão anterior (subconjuntos dos adicionais inline) fica preservada.
ALTER FUNCTION commerce_sync_addons() RENAME TO commerce_sync_addons_before_groups;
REVOKE ALL ON FUNCTION commerce_sync_addons_before_groups() FROM PUBLIC;
CREATE FUNCTION commerce_sync_addons() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
DECLARE
 linked integer; groups jsonb[]; combos integer; combo_n integer; combo_d integer; gi integer; group_len integer; option_idx integer;
 chosen jsonb; names text[]; surcharge integer; combination_sku text; mask integer;
BEGIN
 SELECT count(*) INTO linked FROM commerce_product_addon_categories WHERE product_id=NEW.id;
 -- O espelho é derivado dos vínculos. Quem escreve direto nele é o código publicado antes
 -- desta migration: refaz os vínculos a partir do espelho para os dois lados conviverem.
 IF coalesce(current_setting('app.addon_links_sync',true),'off')<>'on' THEN
  IF linked=0 AND NEW.addon_category_id IS NOT NULL THEN
   INSERT INTO commerce_product_addon_categories(product_id,category_id,tenant_id,store_id,position)
   VALUES(NEW.id,NEW.addon_category_id,NEW.tenant_id,NEW.store_id,0);
  ELSIF TG_OP='UPDATE' AND NEW.addon_category_id IS DISTINCT FROM OLD.addon_category_id THEN
   DELETE FROM commerce_product_addon_categories WHERE product_id=NEW.id
    AND (NEW.addon_category_id IS NULL OR category_id<>NEW.addon_category_id);
   INSERT INTO commerce_product_addon_categories(product_id,category_id,tenant_id,store_id,position)
   SELECT NEW.id,NEW.addon_category_id,NEW.tenant_id,NEW.store_id,0 WHERE NEW.addon_category_id IS NOT NULL
   ON CONFLICT (product_id,category_id) DO UPDATE SET position=0;
  END IF;
 END IF;
 SELECT count(*) INTO linked FROM commerce_product_addon_categories WHERE product_id=NEW.id;

 IF TG_OP='UPDATE' AND linked=0 AND NEW.addons=OLD.addons AND NEW.price_cents=OLD.price_cents
  AND NEW.cost_cents=OLD.cost_cents AND NEW.addon_category_id IS NOT DISTINCT FROM OLD.addon_category_id THEN
  RETURN NEW;
 END IF;

 UPDATE commerce_variants SET active=false,version=version+1 WHERE product_id=NEW.id AND addon_keys IS NOT NULL AND active;

 IF linked>0 THEN
  -- Grupos: exatamente uma opção de cada categoria vinculada, uma variante por combinação.
  SELECT array_agg(c.addons ORDER BY l.position) INTO groups
   FROM commerce_product_addon_categories l JOIN commerce_categories c ON c.id=l.category_id AND c.active
   WHERE l.product_id=NEW.id;
  IF groups IS NULL OR array_length(groups,1)<>linked THEN RETURN NEW; END IF; -- categoria vinculada inativa: produto sem combinações
  IF (SELECT count(DISTINCT lower(e->>'name')) FROM unnest(groups) gr,jsonb_array_elements(gr) e)
    <> (SELECT sum(jsonb_array_length(gr)) FROM unnest(groups) gr) THEN
   RAISE EXCEPTION 'Nomes de adicionais repetidos entre categorias' USING ERRCODE='23514';
  END IF;
  combos:=1;
  FOR gi IN 1..array_length(groups,1) LOOP combos:=combos*jsonb_array_length(groups[gi]); END LOOP;
  FOR combo_n IN 0..combos-1 LOOP
   combo_d:=combo_n; chosen:='[]'::jsonb;
   FOR gi IN 1..array_length(groups,1) LOOP
    group_len:=jsonb_array_length(groups[gi]); option_idx:=combo_d % group_len; combo_d:=combo_d/group_len;
    chosen:=chosen||(groups[gi]->option_idx);
   END LOOP;
   SELECT array_agg(o->>'name' ORDER BY x.ord),sum((o->>'priceCents')::integer) INTO names,surcharge
    FROM jsonb_array_elements(chosen) WITH ORDINALITY x(o,ord);
   combination_sku:='AD-'||md5(NEW.id::text||lower(to_json(names)::text));
   UPDATE commerce_variants SET active=true,addon_keys=names,name=array_to_string(names,' + '),price_cents=NEW.price_cents+surcharge,cost_cents=NEW.cost_cents,version=version+1,updated_at=now()
    WHERE product_id=NEW.id AND addon_keys IS NOT NULL AND sku=combination_sku;
   IF NOT FOUND THEN
    INSERT INTO commerce_variants(tenant_id,store_id,product_id,name,sku,price_cents,cost_cents,addon_keys)
    VALUES(NEW.tenant_id,NEW.store_id,NEW.id,array_to_string(names,' + '),combination_sku,NEW.price_cents+surcharge,NEW.cost_cents,names);
   END IF;
  END LOOP;
  RETURN NEW;
 END IF;

 -- Sem vínculos: subconjuntos dos adicionais inline, como sempre.
 FOR mask IN 1..((1<<jsonb_array_length(NEW.addons))-1) LOOP
  SELECT array_agg(a->>'name' ORDER BY lower(a->>'name')),sum((a->>'priceCents')::integer) INTO names,surcharge
   FROM jsonb_array_elements(NEW.addons) WITH ORDINALITY t(a,n) WHERE (mask & (1<<(n::integer-1)))<>0;
  combination_sku:='AD-'||md5(NEW.id::text||lower(to_json(names)::text));
  UPDATE commerce_variants SET active=true,addon_keys=names,name='Com '||array_to_string(names,' + '),price_cents=NEW.price_cents+surcharge,cost_cents=NEW.cost_cents,version=version+1,updated_at=now()
   WHERE product_id=NEW.id AND addon_keys IS NOT NULL AND sku=combination_sku;
  IF NOT FOUND THEN
   INSERT INTO commerce_variants(tenant_id,store_id,product_id,name,sku,price_cents,cost_cents,addon_keys)
   VALUES(NEW.tenant_id,NEW.store_id,NEW.id,'Com '||array_to_string(names,' + '),combination_sku,NEW.price_cents+surcharge,NEW.cost_cents,names);
  END IF;
 END LOOP;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION commerce_sync_addons() FROM PUBLIC;
-- O gatilho antigo aponta para a função pela identidade (OID), não pelo nome: recriá-lo
-- é obrigatório para que execute a geração nova, agora também quando só o espelho mudar.
DROP TRIGGER commerce_product_addons ON commerce_products;
CREATE TRIGGER commerce_product_addons AFTER INSERT OR UPDATE OF addons,price_cents,cost_cents,addon_category_id ON commerce_products FOR EACH ROW EXECUTE PROCEDURE commerce_sync_addons();

-- Editar as opções de uma categoria regenera todos os produtos vinculados e atualiza a
-- cópia achatada no produto (a propagação antiga só alcançava o espelho, uma categoria).
CREATE FUNCTION commerce_regenerate_group_products() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
BEGIN
 UPDATE commerce_products p SET addons=coalesce((
   SELECT jsonb_agg(o ORDER BY l.position,x.ord)
   FROM commerce_product_addon_categories l
   JOIN commerce_categories c ON c.id=l.category_id AND c.active
   CROSS JOIN LATERAL jsonb_array_elements(c.addons) WITH ORDINALITY x(o,ord)
   WHERE l.product_id=p.id),'[]'::jsonb)
 WHERE p.id IN (SELECT product_id FROM commerce_product_addon_categories WHERE category_id=NEW.id);
 RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION commerce_regenerate_group_products() FROM PUBLIC;
CREATE TRIGGER commerce_category_addons AFTER UPDATE OF addons,active ON commerce_categories
 FOR EACH ROW EXECUTE PROCEDURE commerce_regenerate_group_products();

-- Catálogo público: grupos com nome da categoria para a tela de pedido, e a lista achatada
-- mantida no campo addons para o aplicativo publicado antes desta migration continuar lendo.
CREATE OR REPLACE FUNCTION commerce_public_products_without_images(requested_slug text,query_text text,requested_category uuid,page_limit integer,page_offset integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 WITH eligible AS (
  SELECT p.id,p.name,p.description,p.stock_mode,p.accepts_notes,
   CASE WHEN g.groups='[]'::jsonb THEN p.addons ELSE g.flat END AS addons,g.groups AS addon_groups,
   p.category_id,c.name AS category_name
  FROM commerce_products p JOIN commerce_storefronts f ON f.store_id=p.store_id AND f.tenant_id=p.tenant_id
  LEFT JOIN commerce_categories c ON c.id=p.category_id
  LEFT JOIN LATERAL (
   SELECT (SELECT coalesce(jsonb_agg(o ORDER BY l2.position,x.ord),'[]'::jsonb)
     FROM commerce_product_addon_categories l2 JOIN commerce_categories c2 ON c2.id=l2.category_id AND c2.active
     CROSS JOIN LATERAL jsonb_array_elements(c2.addons) WITH ORDINALITY x(o,ord)
     WHERE l2.product_id=p.id) AS flat,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('categoryId',l2.category_id,'categoryName',c2.name,'options',c2.addons) ORDER BY l2.position),'[]'::jsonb)
     FROM commerce_product_addon_categories l2 JOIN commerce_categories c2 ON c2.id=l2.category_id AND c2.active
     WHERE l2.product_id=p.id) AS groups
  ) g ON true
  WHERE f.slug=requested_slug AND commerce_public_store(requested_slug) IS NOT NULL
   AND p.active AND p.published AND (c.id IS NULL OR c.active)
   AND (coalesce(query_text,'')='' OR position(lower(left(query_text,160)) in lower(p.name))>0)
   AND (requested_category IS NULL OR p.category_id=requested_category)
   AND EXISTS(SELECT 1 FROM commerce_variants v WHERE v.product_id=p.id AND v.active)
 ), page AS (SELECT * FROM eligible ORDER BY name,id LIMIT greatest(1,least(page_limit,50)) OFFSET greatest(0,least(page_offset,100000)))
 SELECT jsonb_build_object('total',(SELECT count(*) FROM eligible),'data',coalesce((SELECT jsonb_agg(jsonb_build_object(
  'id',p.id,'stockMode',p.stock_mode,'acceptsNotes',p.accepts_notes,'addons',p.addons,'addonGroups',p.addon_groups,'name',p.name,'description',p.description,'categoryId',p.category_id,'categoryName',p.category_name,
  'variants',(SELECT jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'addonKeys',v.addon_keys,'attributes',jsonb_build_object('color',coalesce(v.attributes->>'color',''),'size',coalesce(v.attributes->>'size','')),'priceCents',v.price_cents,'available',(p.stock_mode='MADE_TO_ORDER' OR b.on_hand>b.reserved)) ORDER BY v.is_default DESC,v.name,v.id)
   FROM commerce_variants v JOIN commerce_inventory_balances b ON b.variant_id=v.id WHERE v.product_id=p.id AND v.active)
 ) ORDER BY p.name,p.id) FROM page p),'[]'::jsonb))
$$;
CREATE OR REPLACE FUNCTION commerce_live_public_product(requested_store uuid,requested_product uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=rastreia,public,pg_temp AS $$
 SELECT jsonb_build_object('id',p.id,'name',p.name,'description',p.description,'stockMode',p.stock_mode,
 'acceptsNotes',p.accepts_notes,
 'addons',CASE WHEN g.groups='[]'::jsonb THEN p.addons ELSE g.flat END,'addonGroups',g.groups,
 'categoryId',p.category_id,'categoryName',c.name,
 'images',coalesce((SELECT jsonb_agg(jsonb_build_object('id',i.id,'alt',i.alt) ORDER BY i.position,i.id)
 FROM commerce_product_images i WHERE i.product_id=p.id AND NOT i.archived),'[]'::jsonb),
 'variants',(SELECT jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'addonKeys',v.addon_keys,
 'attributes',jsonb_build_object('color',coalesce(v.attributes->>'color',''),'size',coalesce(v.attributes->>'size','')),
 'priceCents',v.price_cents,'available',(p.stock_mode='MADE_TO_ORDER' OR b.on_hand>b.reserved)) ORDER BY v.is_default DESC,v.name,v.id)
 FROM commerce_variants v JOIN commerce_inventory_balances b ON b.variant_id=v.id WHERE v.product_id=p.id AND v.active))
 FROM commerce_products p LEFT JOIN commerce_categories c ON c.id=p.category_id
 JOIN commerce_storefronts f ON f.store_id=p.store_id AND f.tenant_id=p.tenant_id
 LEFT JOIN LATERAL (
  SELECT (SELECT coalesce(jsonb_agg(o ORDER BY l2.position,x.ord),'[]'::jsonb)
    FROM commerce_product_addon_categories l2 JOIN commerce_categories c2 ON c2.id=l2.category_id AND c2.active
    CROSS JOIN LATERAL jsonb_array_elements(c2.addons) WITH ORDINALITY x(o,ord)
    WHERE l2.product_id=p.id) AS flat,
   (SELECT coalesce(jsonb_agg(jsonb_build_object('categoryId',l2.category_id,'categoryName',c2.name,'options',c2.addons) ORDER BY l2.position),'[]'::jsonb)
    FROM commerce_product_addon_categories l2 JOIN commerce_categories c2 ON c2.id=l2.category_id AND c2.active
    WHERE l2.product_id=p.id) AS groups
 ) g ON true
 WHERE p.store_id=requested_store AND p.id=requested_product AND p.active AND p.published
 AND (c.id IS NULL OR c.active) AND commerce_public_store(f.slug) IS NOT NULL
 AND EXISTS(SELECT 1 FROM commerce_variants v JOIN commerce_inventory_balances b ON b.variant_id=v.id WHERE v.product_id=p.id AND v.active)
$$;
