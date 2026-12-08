# PedidoPro

Aplicativo de gestão de delivery. O Cloudflare Worker serve o conteúdo de `public/` e as rotas `/api/*`. A aplicação usa Firebase Auth e Firestore para lojas, catálogo, pedidos e configurações. Mantenha `index.html` e `public/index.html` idênticos.

## Assinaturas

- Lojas têm sete dias gratuitos a partir da criação da loja no Firestore. A mensalidade começa em R$ 39,90. Um Pix real aprovado acrescenta 30 dias a partir do vencimento atual ou da aprovação, o que for posterior. Cada Pix é emitido manualmente. O valor de uma cobrança já emitida é preservado quando a mensalidade muda.
- A aba **Minha assinatura** exibe vigência, tempo grátis, Pix e histórico. O painel **/superadmin** usa a conta Firebase autorizada pelo endpoint existente e permite consultar lojas, pagamentos e faturamento, mudar valores, prorrogar, suspender e reativar.
- O D1 mantém assinaturas e pagamentos em tabelas `billing_*`. O Worker consulta o pagamento diretamente no Mercado Pago e confere referência, ID, conta recebedora, valor, moeda, método e ambiente. O índice de Pix pendente, a chave de idempotência e o gatilho do D1 impedem uma segunda renovação para a mesma cobrança. O webhook assinado confirma com o provedor. O cron de cinco minutos reconcilia pendências e republica alterações de acesso.
- O checkout valida a vigência no Worker antes de enviar o pedido. O Worker também projeta a vigência no Firestore em `billingAccess/{slug}`. A regra usa a hora do servidor para decidir se aceita a criação de um pedido. Loja vencida ou suspensa continua com acesso ao painel, catálogo e pedidos anteriores. Uma falha temporária na atualização da projeção é sinalizada ao administrador e reprocessada pelo cron. Sem projeção válida, a criação de novos pedidos é negada.
- O faturamento considera Pix reais aprovados no mês da aprovação em horário de São Paulo. O histórico também mostra os Pix de teste. O fluxo atual não inicia estornos nem retira automaticamente a vigência por um estorno.

## Configuração e ativação

1. Inspecione o D1 remoto e faça backup antes da mudança. A migração é aditiva e não altera as tabelas anteriores. Aplique `wrangler d1 migrations apply SUBSCRIPTIONS --remote`.
2. Configure no Worker os secrets `FIREBASE_SERVICE_ACCOUNT` (JSON de conta de serviço do projeto Firebase, com acesso de leitura e escrita ao Firestore) e `MP_WEBHOOK_SECRET` (assinatura de Webhooks do Mercado Pago). Configure também `MP_COLLECTOR_ID` com o ID da conta recebedora correspondente ao `MP_ACCESS_TOKEN`. Guarde as credenciais no Cloudflare. O SDK do navegador continua usando a configuração pública do Firebase.
3. No primeiro deploy, use `wrangler deploy --var BILLING_MODE:test --var BILLING_ORDER_GATE:off` para validar a cobrança sem interromper pedidos antes da importação. No Mercado Pago, cadastre a URL HTTPS `/api/billing/webhook` do Worker para notificações de pagamentos e use a assinatura do mesmo ambiente. Valide geração e confirmação de Pix de teste, inclusive o cron. A aprovação de teste fica no histórico e não aumenta a vigência.
4. Antes de publicar as novas regras, abra `/superadmin` e use **Importar lojas existentes** até terminar a paginação. A importação preserva documentos existentes e é segura para repetir. Revise vínculos ignorados e lojas já fora dos sete dias. Prorrogue individualmente as que devam continuar recebendo pedidos durante a transição.
5. Publique as regras com `firebase deploy --only firestore:rules --project pedidos-pro-a641a` e redeploy o Worker sem `BILLING_ORDER_GATE:off` para ativar também a checagem do checkout. Valide um pedido numa loja ativa e o bloqueio numa loja vencida. O menu e o painel da loja permanecem acessíveis nos dois casos.
6. Para aceitar cobranças reais, configure credenciais e webhook da produção e altere `BILLING_MODE` para `live` no deploy. Valide a recepção do webhook e a sincronização em uma cobrança autorizada. Um Pix em estado incerto é mantido pendente até a confirmação do provedor para evitar uma segunda cobrança para a mesma tentativa.

## Testes locais

Execute com Node.js 24.

```sh
node --test tests/billing.test.mjs
cmp index.html public/index.html
wrangler d1 migrations apply SUBSCRIPTIONS --local
wrangler deploy --dry-run
```

Para testar as regras no emulador, instale `firebase-tools`, `@firebase/rules-unit-testing` e `firebase` em um diretório temporário e aponte `BILLING_TEST_DEPS` para ele. O emulador usa Java e o projeto isolado `demo-pedido-pro`.

```sh
BILLING_TEST_DEPS=/caminho/das/dependencias firebase emulators:exec \
  --only firestore --project demo-pedido-pro 'node --test tests/firestore.test.mjs'
```
