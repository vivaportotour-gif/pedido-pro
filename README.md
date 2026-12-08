# PedidoPro

Aplicativo de gestão de delivery. O Cloudflare Worker serve o conteúdo de `public/` e as rotas `/api/*`. A aplicação usa Firebase Auth e Firestore para lojas, catálogo, pedidos e configurações. Mantenha `index.html` e `public/index.html` idênticos.

## Assinaturas

- Lojas têm sete dias gratuitos a partir da criação da loja no Firestore. A mensalidade começa em R$ 39,90. Um Pix real aprovado acrescenta 30 dias a partir do vencimento atual ou da aprovação, o que for posterior. Cada Pix é emitido manualmente. O valor de uma cobrança já emitida é preservado quando a mensalidade muda.
- A aba **Minha assinatura** exibe vigência, tempo grátis, Pix e histórico. O painel **/superadmin** usa a conta Firebase autorizada pelo endpoint existente e permite consultar lojas, pagamentos e faturamento, mudar valores, prorrogar, suspender e reativar.
- O D1 mantém assinaturas e pagamentos em tabelas `billing_*`. O Worker consulta o pagamento diretamente no Mercado Pago e confere referência, ID, conta recebedora, valor, moeda, método e ambiente. O índice de Pix pendente, a chave de idempotência e o gatilho do D1 impedem uma segunda renovação para a mesma cobrança. O webhook assinado confirma com o provedor. O cron de cinco minutos reconcilia pendências e republica alterações de acesso.
- O checkout valida a vigência no Worker antes de enviar o pedido. O Worker também projeta a vigência no Firestore em `billingAccess/{slug}`. A regra usa a hora do servidor para decidir se aceita a criação de um pedido. Loja vencida ou suspensa continua com acesso ao painel, catálogo e pedidos anteriores. Uma falha temporária na atualização da projeção é sinalizada ao administrador e reprocessada pelo cron. Sem projeção válida, a criação de novos pedidos é negada.
- O faturamento considera Pix reais aprovados no mês da aprovação em horário de São Paulo. O histórico também mostra os Pix de teste. O fluxo atual não inicia estornos nem retira automaticamente a vigência por um estorno.

## Configuração e ativação

O Worker está configurado com `BILLING_MODE=live`, `BILLING_ORDER_GATE=off` e `keep_vars=true`. O primeiro deploy habilita a cobrança real e mantém desativada a checagem de vencimento no checkout do Worker durante a preparação. A publicação das regras do Firestore passa a aplicar o bloqueio mesmo enquanto o gate do Worker estiver desligado.

1. Confira a migração no D1 `SUBSCRIPTIONS` e as configurações `FIREBASE_SERVICE_ACCOUNT`, `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET` e `MP_COLLECTOR_ID` no Worker. Preserve os valores no Cloudflare. A migração é aditiva.
2. Após aprovar e integrar o PR, publique o Worker com a configuração da branch. Confirme que o webhook de pagamento do Mercado Pago aponta para `https://portalpedidopro.com.br/api/billing/webhook`. Use uma loja interna para verificar inicialização da assinatura e geração do Pix. Uma verificação ponta a ponta da aprovação em modo `live` requer um Pix real autorizado.
3. Antes de publicar as regras, confira que a loja interna foi sincronizada no Firestore. Se houver outras lojas já cadastradas, use **Importar lojas existentes** em `/superadmin` até concluir a paginação. Revise eventuais vínculos ignorados e as vigências antes de ligar o bloqueio.
4. Publique as regras com `firebase deploy --only firestore:rules --project pedidos-pro-a641a`. Verifique que uma loja ativa recebe um pedido, que uma loja vencida ou suspensa tem a criação de pedidos negada e que o titular mantém acesso aos dados anteriores.
5. Altere `BILLING_ORDER_GATE` para `on` em `wrangler.jsonc` e publique novamente o Worker. Assim, o checkout valida a vigência no D1 antes de enviar o pedido, e o Firestore aplica a restrição de forma independente.

Para testar o fluxo de pagamento em sandbox, use um ambiente separado com `BILLING_MODE=test`, credenciais e webhook de teste. Uma aprovação de teste nunca prorroga a assinatura. Um Pix em estado incerto fica pendente até a confirmação do provedor. Um Pix com valor já estornado no momento da validação fica fora do faturamento e não prorroga a vigência.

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
