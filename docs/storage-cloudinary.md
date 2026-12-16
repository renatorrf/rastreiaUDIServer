# Storage de imagens — Cloudinary (rastreiaUDI)

## O problema (07/12/2026)

As fotos de produtos e logos "sumiam" depois de um tempo. Causa: o `OBJECT_STORAGE_PROVIDER` estava em `local`, guardando os bytes no disco da API. No Cloud Run o sistema de arquivos é efêmero: a imagem aparecia na hora e virava "imagem indisponível" quando a instância reiniciava ou outra réplica respondia. O banco continuava apontando para chaves que não existiam mais.

## A solução

Provedor `cloudinary` no `ObjectStorage` (`src/integrations/objects/object-storage.ts`), sem SDK novo — três chamadas HTTP assinadas (sha1) contra `api.cloudinary.com`:

- **put**: envia a imagem otimizada (WebP do sharp) como base64 para `image/upload`, com `public_id` prefixado pela pasta `CLOUDINARY_FOLDER` (`rastreiaUDI`).
- **open**: lê pela URL de delivery `res.cloudinary.com` fixa; a rota do backend continua validando permissão antes de servir os bytes.
- **remove**: `image/destroy` com `invalidate` para limpar o CDN; "not found" é tratado como sucesso (limpezas duplas são normais).

### Configuração (`.env`)

```
OBJECT_STORAGE_PROVIDER=cloudinary
CLOUDINARY_CLOUD_NAME=...
CLOUDINARY_API_KEY=...
CLOUDINARY_API_SECRET=...
CLOUDINARY_FOLDER=rastreiaUDI
```

Já aplicado no `.env` desta máquina. Em produção, as variáveis entram no segredo do Cloud Run. `local` passou a ser recusado em produção (disco efêmero).

### Exclusão quando o usuário remove

- Foto retirada da galeria (`PATCH .../images`): as chaves arquivadas são lidas na transação e destruídas no Cloudinary **após o commit** — uma falha de rede não desfaz a transação.
- Logo removida: o objeto anterior é destruído após o commit, com log se falhar.
- Upload com COMMIT perdido: a limpeza pós-erro existente agora remove do Cloudinary.

## Pendências e limites

- **Fotos já perdidas**: linhas antigas do banco apontam para chaves locais que não existem mais. Reenviar as fotos é o caminho; não há migração de bytes que não existem.
- `open()` usa a URL pública de delivery: as imagens do Cloudinary ficam acessíveis para quem tem o link (sem assinatura). As permissões continuam válidas nas rotas do backend, mas o link direto do CDN não expira.
- Produtos **arquivados** (`active=false`) não excluem as fotos — o produto pode voltar. Só a remoção da galeria exclui.
- Sem limpeza automática de ativos órfãos por tempo (não há scheduler de garbage collection no Cloudinary).

## Testes

`src/integrations/objects/object-storage.test.ts`: 4 testes cobrindo assinatura HMAC, pasta, URLs fixas, deleção idempotente e rejeição de chave inválida. Suíte de comércio e objetos: 223 testes verdes.
