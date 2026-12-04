# Operação e suporte

## Conferência rápida do dia a dia

| O que conferir | Onde |
|---|---|
| Loja no ar e banco respondendo | `GET /api/health` (devolve `status`, tipo de banco e número de produtos ativos) |
| Pedidos com erro de envio ao WinThor | Gestão → Pedidos: pedidos **Em análise** com o aviso "O envio automático ao WinThor falhou" |
| Bonificações liberadas com a venda bloqueada | WinThor, rotina 336: vendas do e-commerce (`NUMPEDHUBE` começando com `ECOMMERCE-`) bloqueadas com bonificação do mesmo cliente logo depois |
| Vendas que foram para o 3068 por recusa | Gestão → Pedidos: "Vendedor no WinThor" com "vendedor recusado pelo WinThor"; detalhe em `C:\Repos\api\logs\pedidos-api.jsonl` |
| Sincronizações rodando | Airflow: DAGs `ecommerce_produtos_precos` e `ecommerce_estoque` verdes a cada minuto |
| Histórico das cargas completas | Tabela `product_sync_runs` |
| Envios e cancelamentos no WinThor | `C:\Repos\api\logs\pedidos-api.jsonl` |
| E-mails parados | Tabela `order_email_outbox` com `sent_at` vazio e `attempts` alto |

## Problemas comuns

### Cliente não vê preços

1. Ele está aprovado? (Gestão → Clientes; cadastro pendente não vê preço.)
2. As condições comerciais já foram sincronizadas? Cliente aprovado nas últimas 24 horas é sincronizado pelo job de estoque em até 1 a 2 minutos. Fora desse prazo, a carga de produtos e preços (a cada minuto) atualiza.
3. O produto tem preço positivo na região do cliente e na tabela dos planos liberados (`PCTABPR`)?
4. Cliente isento: existe tributação (`PCTABTRIB` + `PCTRIBUT`) do produto para a filial fiscal e a UF do cliente? Sem ela, o preço fica indisponível de propósito.
5. O fornecedor do produto está restrito ao cliente (`PCRESTRICAOVENDA`)?

### Pedido não fecha

| Mensagem | Causa | O que fazer |
|---|---|---|
| "Estamos atualizando as condições do seu cadastro..." | Condições do cliente com mais de 45 minutos | Conferir se a DAG de produtos e preços está rodando |
| "O estoque está sendo atualizado..." | Retrato de estoque com mais de 5 minutos | Conferir a DAG de estoque |
| "A filial de atendimento deste cadastro ainda está sendo atualizada." | Sem filial de estoque 1 ou 3 determinável | Corrigir `CODFILIALESTOQUE` / `CODFILIALNF` no WinThor |
| "O total do pedido excede o limite de crédito disponível..." | Crédito insuficiente | Regra de negócio; liberar crédito no WinThor |
| "Seu cadastro está bloqueado para compras." | `PCCLIENT.BLOQUEIO` diferente de `N` | Regra de negócio |
| "O pedido mínimo no plano X é R$ Y..." | Subtotal abaixo do mínimo do plano escolhido | Regra de negócio; o mínimo de cada plano é o `VLMINPEDIDO` da rotina de planos de pagamento |

### Envio automático ao WinThor falhou

A gestão vê o motivo no pedido. Os mais comuns:

| Motivo | Causa provável | O que fazer |
|---|---|---|
| "O envio de pedidos ao WinThor não está configurado." | `OMEGA_ORDER_API_KEY` ausente ou curta no Railway | Configurar a variável |
| "Envio de pedidos ao WinThor desligado" | `ORDER_SUBMISSION_ENABLED` diferente de `true` na API Ômega | Ligar no `.env` (não precisa reiniciar) |
| "Não foi possível falar com o WinThor agora..." | API Ômega fora do ar ou túnel Cloudflare caído | Conferir a tarefa "Omega Read-only API" e o túnel |
| "Falha no login do WinThor (WTA)." | Senha do usuário da integração mudou ou WTA fora do ar | Atualizar `WTA_PASSWORD_MD5` ou falar com a TI |
| "O WinThor nao confirmou o envio..." | Resposta do WTA perdida e pedido não encontrado | Conferir no WinThor se o pedido entrou (`NUMPEDHUBE = ECOMMERCE-<id>`) antes de digitar |
| "WinThor recusou o pedido: ..." | Regra do WinThor | Ler a mensagem; corrigir o cadastro ou digitar na 316 |
| Conferências da API (cliente bloqueado, preço acima da tabela etc.) | Dados divergentes entre e-commerce e WinThor | Ver a [tabela de conferências](integracao-winthor.md#o-que-a-api-ômega-confere-antes-de-enviar) |

Depois de resolver, digite o pedido no WinThor e informe o NUMPED na gestão. **Antes de digitar, confira se o pedido já não entrou** (procure por `NUMPEDHUBE = ECOMMERCE-<id>` ou pela observação `ECOM <id>`), para não duplicar.

### Cancelamento recusado

- O pedido já estava montado ou faturado no WinThor: não cancela pela loja; tratar pelo processo normal do WinThor.
- "O WinThor nao confirmou o cancelamento": conferir no WinThor se o pedido foi cancelado. O e-commerce só marca como cancelado quando a API confirma. Se foi cancelado no WinThor, a próxima consulta de status (até 3 minutos) marca o pedido como cancelado.

### Pedido do WinThor não aparece para um usuário na rotina 335/336

Permissão do usuário no supervisor ou no RCA do pedido (o vendedor do cliente, o indicado ou o 3068). Ajuste feito pela TI no WinThor.

## Reiniciar a API Ômega

A API roda como tarefa agendada do Windows ("Omega Read-only API") e precisa de um PowerShell **como administrador** para reiniciar. Reinício só é necessário quando o código da API muda. Mudanças no `.env` da rota de pedidos valem no pedido seguinte.

Antes de alterar o código da API, faça uma cópia em `C:\Repos\api\_backup\<descrição>-<data>`, porque a API não está em um repositório git.

## Segurança

- Segredos ficam no painel do Railway, no `.env` da API Ômega e nas Connections do Airflow. Nunca no repositório, em logs ou no navegador.
- O navegador recebe só a chave publishable do Supabase. Chaves da API Ômega, do Resend, do Supabase (service role) e o token de sincronização ficam no servidor.
- As rotas de integração exigem `PRODUCT_SYNC_TOKEN` (comparação em tempo constante). As rotas de pedido da API Ômega exigem uma chave própria (`X-Order-API-Key`), separada da chave de leitura.
- Consultas públicas têm limite de tentativas por IP: e-mail (30 a cada 15 min), primeiro acesso (10), vínculo de conta (20) e CEP (60).
- A loja não mostra ao cliente nomes de tabelas, colunas, posições ou do sistema comercial.

### Recomendações pendentes

- Criar um usuário próprio de integração no WinThor, em vez do usuário pessoal, e trocar a senha do usuário pessoal usado até agora.
- Trocar a Connection `lancamentos_oracle_filial` por um usuário Oracle **somente leitura**. Hoje ela usa o dono do schema, que tem privilégios de alteração.
- Salvar no Supabase o novo texto do modelo de convite.

## Atualizar a documentação

Ao mudar uma regra, atualize o documento correspondente em `docs/` no mesmo commit. Mudanças na API Ômega também vão para `C:\Repos\api\README.md`.
