# Parceiros comerciais: cadastro, comissões e repasse

Implementado em 11/12/2026. Migration `0084_partner_program.sql`.

## Regras de negócio

- **Parceiro comercial** é quem vende a plataforma. O Master cadastra nome, e-mail, senha, % de comissão e situação (ativo/bloqueado).
- **Comissão** = `% sobre cada mensalidade paga` pelo cliente. O percentual é fixo por parceiro; comissões já criadas guardam a taxa e o valor do momento.
- **Setup** = valor avulso informado na venda, em reais. Vira uma comissão única por empresa no momento do provisionamento.
- Comissão só nasce em fatura **paga** (Pix BTG ou registro manual).
- **Repasse** é o registro manual de que o Master pagou ao parceiro. Marca as comissões escolhidas como pagas.

## Modelo de dados

| Objeto | Papel |
|---|---|
| `partners` | Cadastro e senha do parceiro |
| `companies.partner_id` | Empresa criada pelo parceiro |
| `partner_commissions` | Uma linha por origem: `MONTHLY` (única por fatura) ou `SETUP` (única por empresa); `PENDING` ou `PAID` |
| `partner_settlements` | Repasse pago: total, referência, motivo |
| `platform_audit_logs.actor_partner_id` | Ações do parceiro na auditoria |

Funções em SQL: `partner_commission_apply` (chamada por `invoice_pix_settle` e por `registerInvoicePayment`), `partner_setup_commission`, `partner_settle`, e as de leitura do portal do parceiro (`partner_self`, `partner_companies`, `partner_company_units`, `partner_commission_list`, `partner_settlement_list`).

## Acesso

O parceiro entra no **mesmo portal do Master**, com papel `PARTNER`:

- Login em `/platform/parceiro/login` (`POST /platform/auth/partner-login`), só com e-mail e senha. **Não usa o token de acesso do Master**, e essa porta nunca abre uma conta Master (responde 403).
- Todo token `PARTNER` só passa em `/platform/partner*`. Qualquer outra rota `/platform/*` responde 403.
- Parceiro bloqueado não consegue renovar a sessão.
- No app, o parceiro vê apenas **Meus clientes**, **Novo cliente** e **Meus repasses**.

## Rotas

Master (exigem senha de confirmação e `Idempotency-Key` nas mutações):

| Método e caminho | Para quê |
|---|---|
| `GET /platform/partners` | Listar parceiros com totais a repassar e já repassados |
| `POST /platform/partners` | Cadastrar parceiro |
| `PATCH /platform/partners/:id` | Editar nome, %, situação, senha e observações |
| `GET /platform/partners/:id/statement` | Extrato: comissões e repasses |
| `POST /platform/partners/:id/settlements` | Registrar repasse de uma lista de comissões pendentes |

Parceiro:

| Método e caminho | Para quê |
|---|---|
| `GET /platform/partner/overview` | Dados do parceiro e totais |
| `POST /platform/partner/provision` | Provisionar cliente (grupo, empresas, unidades, gestor); a venda é vinculada ao próprio parceiro e o setup é o valor informado |
| `GET /platform/partner/companies` | Empresas que ele criou, com suas unidades |
| `PATCH /platform/partner/companies/:id` | Editar **somente** empresa criada por ele |
| `GET /platform/partner/commissions` | Extrato de comissões e repasses |

O provisionamento feito pelo Master (`/platform/organizations/provision`) aceita `partnerId` e `setupAmountCents` opcionais por empresa.

## Telas

- **Master → Plataforma → Parceiros comerciais** (`/platform/parceiros`): lista, cadastro/edição, extrato e “Registrar repasse”.
- **Master → Novo cliente**: campos “Parceiro da venda” e “Setup da venda (R$)” por empresa.
- **Parceiro → Meus clientes**: lista das empresas criadas, edição e atalho para Novo cliente.
- **Parceiro → Meus repasses**: resumo, comissões e repasses (somente leitura).

## Limites conhecidos

- O repasse é um **registro**: o dinheiro não é transferido automaticamente ao parceiro.
- Estorno ou cancelamento depois do pagamento **não reverte** a comissão; o ajuste é manual pelo extrato.
- Não há recuperação de senha pelo próprio parceiro: o Master define uma nova senha na edição do parceiro.
- Para editar uma empresa, o parceiro digita o CNPJ de novo (ele não é devolvido pela API, por ser dado cifrado).

## Pendências de operação

- A migration `0084` precisa ser aplicada no banco antes de publicar a API.
- Depende também das migrations `0082` e `0083` (cobrança Pix da plataforma).
