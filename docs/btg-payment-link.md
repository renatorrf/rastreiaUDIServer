# Cartão online — BTG Pay Link de pagamento

## O que é

O cliente escolhe **Cartão online** no checkout; o backend cria um link de pagamento na API BTG Pay e o app abre a página hospedada do banco (`linkUrl`). Nenhum dado de cartão passa pelo RastreiaAPP. A confirmação segue a mesma disciplina do Pix: o worker consulta a API autenticada e liquida uma única vez; o webhook só antecipa a consulta.

## Regras do produto confirmadas na documentação BTG (05/12/2026)

- Criar link: `POST /companies/{CNPJ}/banking/payment-link` — sandbox `https://api.sandbox.empresas.btgpactual.com`, produção `https://api.empresas.btgpactual.com`.
- `paymentMethods` aceita somente `CREDIT_CARD`; `amount` em reais de **5 a 9.999.999,99**; `type` `SINGLE` vira `PAID` após o primeiro pagamento.
- `account` (número com dígito + agência) é obrigatório e validado contra o beneficiário — informado pelo Master no vínculo da empresa (`activationAccountNumber`/`activationAccountBranch`).
- `details` é obrigatório com `CREDIT_CARD`: `limits.maxInstallments` de 1 a 24 e **no máximo valor/5** (cada parcela ≥ R$ 5); `card.transferCardFeesToPayer` default false.
- Cobranças do link: `GET /companies/{CNPJ}/banking/payment-link/{paymentLinkId}/collection` — status `PAID` com `paidAt` liquida o pedido.
- Cancelar link pendente: `DELETE .../payment-link/{paymentLinkId}` (204; PAID/EXPIRED/CANCELED → 422). Hoje a expiração local marca `EXPIRED` sem cancelar remotamente; pendência conhecida.
- Escopo OAuth: a referência da API usa `brn:btg:empresas:banking:payment-link` e a ficha técnica usa `brn:btg:empresas:payment-link`. Padrão do servidor: o da referência, configurável por `BTG_PAYMENT_LINK_SCOPE`. Empresas vinculadas precisam **reautorizar** depois de habilitar o produto.
- Webhooks do produto: `payment-link.created/activated/paid/updated/expired/cancelled/failed`; o servidor trata `payment-link.paid`. Envelope suposto igual ao Pix (`{webhookId,event,data}` + Bearer secret) — **recebimento real ainda não homologado**; polling cobre a lacuna.

## Fluxo no servidor

1. Checkout com `paymentMethod='CARD_ONLINE'` (exige `card_online_enabled` na loja e total ≥ R$ 5,00) cria `commerce_card_payments` em `CREATED`, reserva 15 minutos.
2. Worker dedicado (tick de 10 s, até 3 pedidos): grava `REQUESTED` antes do POST; timeout/reposta incerta vira `REVIEW_REQUIRED` e **nunca repete o POST**.
3. `PENDING` guarda `provider_id`, `link_name`, `link_url`. Consulta lista cobranças do link; exatamente um `PAID` com valor igual e dentro do prazo → `commerce_card_settle` (financeiro `CARD`), com liberação automática igual ao Pix (loja aberta + gestor ativo), senão `RECEIVED` aguardando a loja.
4. Webhook `payment-link.paid` (mesma URL do Pix, ID/segredo próprios da aplicação) apenas antecipa `next_check_at` com recibo idempotente em `btg_card_webhook_receipts`.

## Passos de ativação

1. Aplicar 0081 (após 0080) e publicar backend/worker/frontend juntos.
2. Ativação BTG → aplicar o produto Link de pagamento na aplicação; cadastrar o segundo webhook (mesma URL, evento `payment-link.paid`); informar ID e segredo do cartão.
3. Vínculo da empresa: marcar **Habilitar cartão online**, informar conta e agência BTG de recebimento; gestor reautoriza em Contas bancárias.
4. Loja: Publicação do catálogo → Pagamento e entrega → habilitar cartão online e parcelas máximas (a rota valida a configuração bancária antes de salvar).
5. Homologar com cobrança real autorizada pelo responsável; nenhuma cobrança real foi feita nesta revisão.

## Pendências

- Devolução automática de cartão não implementada (igual Pix: marcador + conferência).
- Cancelamento remoto do link na expiração não implementado.
- `payment-link.paid` real não validado; formato do envelope confirmado só para o Pix.
