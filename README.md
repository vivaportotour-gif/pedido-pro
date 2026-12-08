# PedidoPro

Aplicativo de gestão de delivery. O Cloudflare Worker serve o conteúdo de `public/` e as rotas `/api/*`. A aplicação usa Firebase Auth e Firestore para lojas, catálogo, pedidos e configurações. Mantenha `index.html` e `public/index.html` idênticos.

## Assinaturas

- Lojas têm sete dias gratuitos a partir da criação no Firestore. Os planos pagos padrão são R$ 29,90 por 30 dias e R$ 299,90 por 365 dias. O anual economiza R$ 58,90 em relação a doze mensalidades padrão. Os planos oferecem os mesmos recursos e não têm renovação automática. Preços mensais individuais e cobranças já emitidas são preservados. O período de um pagamento aprovado começa no vencimento atual ou na aprovação, o que for posterior.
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

## Prévia do PR no Cloudflare

O Wrangler 4.171.1 usa o bloco `previews` em `wrangler preview`. A prévia do PedidoPro usa `BILLING_MODE=test`, `BILLING_ORDER_GATE=off` e não tem binding D1 no arquivo. O Worker desliga Firebase, Pix, rotas administrativas e o cron nessa prévia. Ela pode ser publicada sem criar um D1 e serve para revisar a interface com a demonstração local.

Use `npx wrangler@4.171.1 preview --ignore-base-config` ao criar a prévia manualmente. Se a integração de build executar apenas `npx wrangler preview`, confira no painel do Cloudflare que a configuração base de Previews e a prévia existente não têm bindings ou secrets de produção. A opção `--ignore-base-config` só afeta a criação de prévias novas nessa versão. Mantenha as credenciais de sandbox e produção em ambientes separados e evite passar arquivos de secrets de produção ao comando de preview.

## Painel do superadministrador

O painel usa dados do D1. Os cards de situação e a receita recorrente estimada refletem a base atual. O período selecionado filtra o faturamento recebido, os pagamentos, o histórico administrativo e os cadastros recentes. Os gráficos de faturamento e crescimento exibem o ano selecionado. A receita recorrente estimada soma a mensalidade das lojas com assinatura ativa, e o faturamento recebido soma somente Pix reais aprovados. Os relatórios CSV respeitam o período e, para pagamentos, a loja selecionada.

- Use **Importar lojas existentes** se houver lojas ainda fora da listagem ou cadastros antigos sem contato no D1. A importação consulta os e-mails na conta Firebase. O telefone administrativo pode ser preenchido em **Editar cadastro**.
- O cadastro manual cria uma loja inicialmente fechada e envia um e-mail do Firebase para o proprietário definir a senha. Nenhuma senha inicial é exibida ou armazenada no D1. A redefinição usa o e-mail atual registrado no Firebase Auth.
- **Liberar manualmente**, **Conceder dias grátis** e **Prorrogar assinatura** registram dias e motivo na trilha administrativa, sem gerar receita recebida. A suspensão bloqueia o checkout da loja. O arquivamento exige o endereço da loja e o motivo, fecha a loja, desabilita a conta e preserva os documentos, pedidos e pagamentos. Um token Firebase emitido antes da revogação pode persistir até expirar nos serviços que o validam sem consultar a revogação.
- As operações externas aparecem como pendentes, concluídas ou com falha no histórico. Use **Retomar** para repetir a mesma operação após uma falha. Se a resposta do serviço de e-mail se perder, o Firebase pode enviar outro link ao retomar a tentativa.

### Publicação do painel

1. Aplique a migração aditiva com `npx wrangler@4.171.1 d1 migrations apply SUBSCRIPTIONS --remote` antes de publicar o Worker atualizado.
2. Confira se a conta de serviço Firebase já configurada tem permissões para ler, criar e atualizar usuários no Firebase Authentication (por exemplo, a função IAM Administrador do Firebase Authentication) e acesso de leitura e escrita ao Firestore. Use a mesma credencial que já está configurada no Worker.
3. Publique o Worker e valide com uma loja interna o cadastro, a entrega do e-mail, a edição e o arquivamento. Mantenha `BILLING_ORDER_GATE=off` e não publique as regras de vencimento do Firestore nesta etapa. O gate desligado permite pedidos de lojas vencidas, mas o checkout respeita suspensões individuais.

## Diagnóstico do Pix de assinatura

A criação do Pix usa a resposta do POST para localizar o pagamento. O Worker consulta `GET /v1/payments/{id}` e só então confere ID, referência, conta recebedora, ambiente, método, moeda e valor em centavos. O webhook e o cron usam a mesma validação. A vigência só é prorrogada após aprovação real e confirmação de ausência de estorno.

No Cloudflare, procure pelo log **Pix: divergência na resposta do Mercado Pago**. O estágio `creation` indica a resposta de criação e `consultation` indica a consulta por ID. A lista `differences` informa os campos ausentes ou divergentes e seus tipos. Os logs não incluem referência, IDs, e-mail, conteúdo do QR ou credenciais.

Para recuperar uma cobrança pendente, use **Consultar Pix** na aba **Minha assinatura**. O Worker tenta encontrar o pagamento pelo ID já conhecido ou pela referência antes de qualquer reenvio. Se precisar reenviar, usa a mesma chave de idempotência dentro da janela original. Resultados ambíguos e cobranças ainda incertas ficam pendentes para reconciliação. O Pix copia e cola vem da consulta validada. Quando o Mercado Pago fornece o código, mas não a imagem, a interface gera o QR a partir do próprio código.

### Diagnóstico de conta recebedora

No `/superadmin`, escolha um estabelecimento e clique em **Diagnóstico Pix**. O Worker consulta `GET /users/me` com o token configurado e compara o ID autenticado, o `MP_COLLECTOR_ID` e o `collector_id` da cobrança pendente. A cobrança é localizada pelo ID armazenado ou pela referência, com preferência por pendências do ambiente atual.

Uma diferença entre o ID autenticado e o recebedor confirma que a cobrança está vinculada a outra conta. Se o pagamento não estiver acessível pelo token atual, a conclusão é inconclusiva. O diagnóstico é de leitura, não reconcilia pagamentos, não emite cobranças e não retorna o token.

Para testar o fluxo de login do Superadmin em Chromium com respostas simuladas, instale também `playwright-core` no diretório de dependências e execute `BILLING_TEST_DEPS=/caminho/das/dependencias node --test tests/superadmin.browser.mjs`. O teste usa `/usr/bin/chromium` por padrão. Ajuste `PEDIDO_CHROMIUM` se necessário.

### Verificação de acesso ao Superadmin

As rotas `/superadmin` e `/superadmin/` servem a página pelo Worker. A página administrativa usa `/superadmin-app.js` e ambas as respostas pedem ao navegador e ao CDN que não as armazenem em cache. Se uma regra de cache personalizada do Cloudflare sobrepuser esses cabeçalhos, confira a regra antes de revalidar o login.

O painel distingue falha ao obter o ID Token do Firebase, ausência de resposta da API e resposta do Worker. Quando exibido, o código de verificação pode ser procurado no log `Superadmin: verificação da sessão`. Esse evento registra somente o código aleatório e o status HTTP.

A inicialização administrativa e a verificação de acesso têm limite de espera de 15 segundos por etapa. A verificação compartilha o prazo entre a obtenção do token, a consulta ao Worker e uma eventual renovação do token. A tela oferece nova tentativa após o prazo. Uma conclusão tardia de uma tentativa expirada não abre o painel.

### E-mails de confirmação da assinatura

A migração `0003_notifications_and_menu_addresses.sql` registra uma notificação no D1 na mesma transação que confirma o Pix real. Um cron a cada cinco minutos processa a fila separadamente do cron de pagamentos. O primeiro Pix aprovado gera boas-vindas, e os posteriores geram confirmação de renovação. A mensagem usa os dados do contratante, quando cadastrados, e o vencimento registrado na aprovação. Pagamentos já aprovados antes da migração entram apenas na contagem de primeira assinatura.

Antes de publicar, aplique a migração com `wrangler d1 migrations apply SUBSCRIPTIONS --remote`. No Worker de produção, configure `RESEND_API_KEY` como secret e `RESEND_FROM_EMAIL` com um remetente de domínio verificado no Resend. As notificações aguardam na fila enquanto o remetente e a chave não estiverem configurados. No painel do Superadmin, em **Notificações**, acompanhe os envios e solicite reenvios. Um envio inconclusivo fora da janela segura exige conferência no Resend antes de qualquer novo envio. O canal atual é e-mail. Uma integração com WhatsApp poderá usar a mesma fila com transporte próprio e consentimento do destinatário.

### Endereço público do cardápio

O endereço personalizado fica em `/cardapio/{endereço}`. A loja mantém seus identificadores internos e todos os dados. O primeiro endereço usa o nome comercial com um sufixo quando já há outra loja com a mesma sugestão. Os endereços anteriores ficam reservados à loja e redirecionam para a versão atual com os parâmetros de acompanhamento preservados. O cron preenche os endereços das assinaturas existentes; a abertura do painel também inicializa o endereço da loja. No Superadmin, use **Importar lojas existentes** caso uma loja mais antiga ainda não conste no D1.


### Publicação dos planos e Checkout Pro

Aplique `0004_subscription_plans.sql` no D1 antes de publicar o Worker. A migração preserva os IDs, Pix pendentes, valores das cobranças e vencimentos. Ela atualiza mensalidades padrão e mantém preços individuais. O Checkout Pro usa o token, a conta recebedora e a assinatura de webhook do Mercado Pago já configurados. Confira, em uma loja interna, se a conta aceita cartão de crédito no Checkout Pro e se o webhook de pagamentos está ativo. Valide primeiro em um ambiente de teste separado e confirme o fluxo do site em produção com um pagamento autorizado. A página de retorno do Checkout Pro mostra o estado da assinatura, enquanto somente uma confirmação verificada pelo Worker pode liberar acesso.
