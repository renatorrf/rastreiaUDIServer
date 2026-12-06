# Cobranças da plataforma: emissão automática e Pix BTG

## O que mudou (06/12/2026)

A cobrança da mensalidade dos lojistas passou a ser feita sem intervenção do Master e paga por Pix dentro do app:

| Antes | Agora |
|---|---|
| O worker gerava só o rascunho; o Master emitia cada fatura | Com a conta recebedora pronta, a mensalidade da unidade é **emitida sozinha** (`billing_profiles.auto_issue`, ligado por padrão) |
| Pagamento só por registro manual | O lojista vê o **QR Pix e o copia-e-cola** em Faturas; a confirmação é do banco |
| Sem conta da plataforma | O Master cadastra e autoriza a **conta BTG da própria plataforma** em Ativação BTG |
| Sem conta configurada | Mesmo comportamento de antes: rascunho aguardando emissão manual |

## Correção incluída

A geração mensal que já existia **nunca tinha funcionado**: três `INSERT ... SELECT $1,$2,...` do worker mandavam parâmetros sem tipo e o PostgreSQL recusava (`column "tenant_id" is of type uuid but expression is of type text`). Foram adicionados os casts em `billing-worker.service.ts` (rascunho, itens e aviso de inadimplência).

## Conta recebedora (migration 0082)

- `btg_platform_receivers`: uma linha — aplicação de produção, CNPJ (cifrado), chave Pix, tokens (cifrados), `application_version`. Qualquer alteração zera a autorização.
- Acesso só por funções `SECURITY DEFINER` (`btg_receiver_*`), porque o worker e o callback do OAuth rodam sem sessão.
- Rotas do Master: `GET/PUT /platform/btg/receiver` e `POST /platform/btg/receiver/authorization` (senha de confirmação + idempotência + auditoria).
- Autorização: mesmo cliente e callback de `/integrations/btg/callback`, com estado próprio (`purpose = btg-platform-receiver`) e escopo só de Pix. O callback passa a despachar pelo `purpose`.

## Cobrança da fatura (migration 0083)

- `invoice_pix_charges`: uma cobrança ativa por fatura (`CREATED → REQUESTED → PENDING → PAID | EXPIRED | REVIEW_REQUIRED | FAILED | CANCELLED`), histórico preservado.
- `invoice_payments` aceita `source='PIX'` sem ator Master, com `UNIQUE(provider, external_id)`.
- Funções: `invoice_pix_ensure`, `invoice_pix_settle`, `invoice_pix_retry`, `invoice_auto_issue`, `invoice_pix_close` (gatilho quando a fatura é paga ou cancelada).

## Fluxo no worker

1. `processBillingBatch` (lote de manutenção): gera a mensalidade, emite se `auto_issue` e houver conta pronta, e cria a cobrança de toda fatura em aberto com saldo.
2. `maintainInvoicePix` (tick de 30 s, 5 por tick): grava `REQUESTED` antes do POST e **nunca repete o POST** em resultado incerto; a consulta adota a cobrança pelo texto `Rastreia <id da cobrança>` ou a marca `FAILED`.
3. Pago com valor igual ao da cobrança e saldo inalterado → baixa a fatura, lança o pagamento e **libera o bloqueio da unidade**. Valor divergente, saldo alterado ou pagamento após quitação/cancelamento → `REVIEW_REQUIRED`, sem baixar.
4. Cobrança expirada com fatura em aberto → nova cobrança. Validade: vencimento + tolerância, nunca menos que três dias.
5. Pagamento manual ou cancelamento encerra a cobrança aberta; um Pix que chegue depois fica em conferência para o Master (não há devolução automática).

A confirmação é só por consulta na API do banco. O webhook Pix continua intacto e não faz nada com essas cobranças.

## Ativação

1. Aplicar 0082 e 0083, depois publicar backend e worker juntos.
2. Master → Ativação BTG → **Conta recebedora da plataforma**: aplicação de produção, CNPJ e chave Pix da plataforma, motivo e senha. Depois **Autorizar conta no BTG** (entra com a conta da plataforma).
3. Conferir que a situação ficou "Pronta para receber as cobranças".
4. Nas unidades, manter "Gerar a mensalidade todo mês" e, se quiser revisão antes de emitir, desmarcar "Emitir e cobrar por Pix automaticamente".

## Pendências e limites

- **Prazo máximo de expiração** aceito pelo BTG não confirmado; renovação e `FAILED` visível cobrem o caso.
- Autorização da conta da plataforma nunca foi feita de verdade; **nenhuma cobrança real foi feita**.
- A consulta ao banco lista todas as cobranças do local (`locationId`); revisar quando o volume crescer.
- Devolução automática não implementada.
- O lote de manutenção roda com o papel do próprio pool, como já fazia; as escritas novas passam por funções `SECURITY DEFINER`.
