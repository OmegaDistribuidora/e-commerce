# Arquitetura

## Peças do sistema

```
                       ┌──────────────────────────────┐
  Navegador ─────────► │ E-commerce (Railway)         │ ◄──── Supabase Auth (login de clientes)
  (React/Vite)         │ Express + PostgreSQL privado │ ────► Resend (e-mails de pedido)
                       └──────┬───────────────▲───────┘ ────► ViaCEP (consulta de CEP)
                              │ HTTPS         │ HTTPS (PRODUCT_SYNC_TOKEN)
                              │ X-API-Key /   │
                              │ X-Order-API-Key
                              ▼               │
              ┌──────────────────────────┐  ┌─┴──────────────────────────┐
              │ API Ômega (servidor da   │  │ Airflow (WSL no servidor)  │
              │ empresa, 127.0.0.1:8787) │  │ DAGs a cada minuto         │
              │ via Cloudflare Tunnel    │  └─┬──────────────────────────┘
              └──┬──────────────┬────────┘    │ leitura Oracle
                 │ leitura      │ HTTP rede   ▼
                 ▼ Oracle       ▼ interna   ┌──────────────┐
           ┌──────────────┐  ┌──────────┐   │ WinThor      │
           │ WinThor      │◄─│ WTA      │   │ (Oracle)     │
           │ (Oracle)     │  │ API TOTVS│   └──────────────┘
           └──────────────┘  └──────────┘
```

| Peça | Onde roda | Função |
|---|---|---|
| Frontend | `src/` (React + TypeScript, Vite), servido pelo próprio Express em produção | Loja, área do cliente (`/conta`, `/pedidos`), área de gestão (`/gestao`), páginas institucionais |
| Backend | `server/index.js` (Express 5, Node ≥ 20) no Railway, serviço `e-commerce` | API HTTP, regras de preço, pedido, crédito, estoque, integração |
| Banco | PostgreSQL do Railway, acessível só pela rede privada | Catálogo, preços, clientes, carrinhos, pedidos, campanhas, cupons, fotos |
| Autenticação de clientes | Supabase Auth | E-mail e senha, convites, recuperação de senha. Só autenticação: nenhum dado comercial fica no Supabase |
| API Ômega | `C:\Repos\api` (FastAPI), tarefa agendada "Omega Read-only API" do Windows, porta 8787, exposta por Cloudflare Tunnel | Leitura do WinThor e do DW (cadastro de clientes, status e histórico de pedidos) e envio e cancelamento de pedidos |
| WTA | `http://10.85.113.33` (rede interna) | API oficial da TOTVS que grava e cancela pedidos no WinThor |
| Airflow | WSL do servidor, `~/airflow/dags` | DAGs `ecommerce_produtos_precos` e `ecommerce_estoque`, que leem o Oracle e enviam ao e-commerce |
| Resend | Serviço externo | Entrega dos e-mails de andamento do pedido |

O e-commerce nunca acessa o Oracle do WinThor diretamente. Toda leitura passa pela API Ômega ou chega pelas DAGs. Toda escrita no WinThor passa pela API Ômega, que usa a API oficial (WTA). Nenhuma tabela do WinThor é alterada diretamente.

## Fluxos principais

1. **Catálogo e preços:** Airflow lê o WinThor e envia por HTTPS às rotas `/api/integrations/*` do e-commerce. O e-commerce grava só o que mudou. Veja [Sincronizações](../airflow/README.md).
2. **Login:** o navegador autentica no Supabase. O backend valida o JWT em toda requisição e liga o usuário a um cliente (`customers.supabase_user_id`) ou a um usuário interno (`staff_users`). Veja [Clientes e acesso](clientes-e-acesso.md).
3. **Pedido:** o backend recalcula e grava o pedido e, logo após o `COMMIT`, envia ao WinThor em segundo plano pela API Ômega. Veja [Pedidos](pedidos.md) e [Integração com o WinThor](integracao-winthor.md).
4. **Status:** a cada minuto o servidor consulta na API Ômega os pedidos que não são consultados há mais de 3 minutos. Também consulta ao abrir a lista de pedidos.
5. **E-mails:** cada mudança de etapa grava uma linha em `order_email_outbox`. Um trabalhador interno envia pelo Resend a cada 30 segundos.

## Código

| Caminho | Conteúdo |
|---|---|
| `server/index.js` | Rotas da API, regras de preço, pedido, crédito, estoque, status, envio e cancelamento no WinThor |
| `server/db.js` | Conexão, criação e migração do schema na inicialização, banco em memória (pg-mem) para desenvolvimento, conta administrativa inicial |
| `server/schema.sql` | Schema base do PostgreSQL |
| `server/validation.js` | Validação (zod) de todas as entradas, inclusive das cargas do Airflow |
| `server/auth.js` | Senhas (`scrypt`) e sessões em cookie HTTP-only dos usuários internos legados |
| `server/supabase-auth.js` | Validação do JWT do Supabase e chamadas administrativas (convite, troca de e-mail, remoção) |
| `server/order-email.js` | Fila e envio dos e-mails de andamento do pedido |
| `server/managed-campaigns.js`, `server/campaign-routes.js` | Regras e rotas das campanhas criadas na gestão |
| `server/purchase-multiple.js` | Múltiplo de venda aplicado por filial |
| `src/App.tsx` | Loja, catálogo, carrinho, checkout e roteamento das páginas |
| `src/AccountPage.tsx`, `src/OrdersPage.tsx` | Área do cliente e pedidos do cliente |
| `src/StaffPortal.tsx` | Área de gestão |
| `src/OrderProgress.tsx`, `src/orderStatus.ts` | Barra de progresso e nomes dos status do pedido |
| `scripts/sync-ecommerce-winthor.py` | Carga de produtos, preços, ajustes tributários e condições comerciais |
| `scripts/sync-ecommerce-stock.py` | Carga de estoque e liberação rápida de preços de clientes novos |
| `airflow/dags/` | Cópia versionada das DAGs (a instalação do Airflow precisa ser atualizada manualmente) |
| `.railway/railway.ts` | Infraestrutura do serviço no Railway |

Páginas do frontend: `/` (loja), `/conta` (minha conta), `/pedidos` (meus pedidos), `/gestao` (área interna), `/campanhas`, `/sobre`, `/parceiros`, `/privacidade`.

## Variáveis de ambiente do e-commerce (Railway)

Segredos ficam só no painel do Railway; nunca no repositório nem em variáveis `VITE_*`. O arquivo `.railway/railway.ts` declara as variáveis como não gerenciadas pelo código.

| Variável | Obrigatória | Uso |
|---|---|---|
| `DATABASE_URL` | Sim | Referência ao PostgreSQL do Railway (`${{Postgres.DATABASE_URL}}`). Sem ela o servidor sobe com banco em memória (só para desenvolvimento) |
| `PORT` | Injetada | Porta HTTP; o Railway define sozinho |
| `PUBLIC_URL` | Sim | Endereço público usado nos links dos e-mails |
| `SUPABASE_URL`, `SUPABASE_JWT_AUDIENCE`, `SUPABASE_SERVICE_ROLE_KEY` | Sim | Validação de login e administração de usuários no Supabase |
| `SUPABASE_PUBLISHABLE_KEY` | Sim | Usada pelo backend para disparar e-mails de primeiro acesso |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` | Sim | Únicas chaves expostas ao navegador |
| `ADMIN_EMAIL`, `ADMIN_NAME`, `ADMIN_PASSWORD`, `ADMIN_PASSWORD_RESET` | Na primeira implantação | Criação ou redefinição da conta administrativa inicial |
| `PRODUCT_SYNC_TOKEN` | Sim | Token das rotas `/api/integrations/*`, igual à senha da Connection `ecommerce_api` do Airflow |
| `PRODUCT_SYNC_MIN_COUNT` | Não (100) | Mínimo de produtos, preços e ajustes numa carga completa |
| `STOCK_SYNC_MIN_COUNT` | Não (100) | Mínimo de itens de estoque por filial |
| `STOCK_MAX_AGE_MINUTES` | Não (5) | Idade máxima do retrato de estoque para finalizar pedido |
| `CUSTOMER_CONDITIONS_MAX_AGE_MINUTES` | Não (45) | Idade máxima das condições comerciais do cliente para finalizar pedido |
| `OMEGA_API_URL` | Sim | Endereço da API Ômega |
| `OMEGA_API_KEY` | Sim | Chave de leitura da API Ômega (cadastro de clientes, status e histórico) |
| `OMEGA_ORDER_API_KEY` | Sim para enviar pedidos | Chave exclusiva de envio e cancelamento (mínimo 32 caracteres), igual a `ORDER_API_KEY` no `.env` da API Ômega |
| `OMEGA_BONUS_PLAN_CODE` | Não (8) | Plano de pagamento da bonificação |
| `ORDER_STATUS_CACHE_MINUTES` | Não (3) | Intervalo mínimo entre consultas de status de um mesmo pedido |
| `RESEND_API_KEY`, `ORDER_EMAIL_FROM` | Para e-mails | Envio dos e-mails de pedido. Sem a chave, os e-mails ficam na fila |
| `SOURCE_DATABASE_URL`, `SOURCE_PGSSLMODE`, `PGSSLMODE` | Não | Banco de origem opcional (`filial.dcliente`) e SSL |

As variáveis da API Ômega (envio de pedidos e WTA) estão em [Integração com o WinThor](integracao-winthor.md#configuração).

## Tabelas do PostgreSQL

O schema é aplicado e migrado automaticamente na inicialização (`initializeDatabase` em `server/db.js`): `CREATE TABLE IF NOT EXISTS` e `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. Não há passo manual de migração.

| Tabela | Conteúdo |
|---|---|
| `products` | Catálogo sincronizado do WinThor, fotos enviadas pela gestão, pedidos dos últimos 30 dias (ordenação) |
| `region_prices` | Uma linha por região e produto, com `price_1` a `price_7` (as colunas `PTABELA1` a `PTABELA7`) |
| `product_tax_adjustments` | Acréscimo de isentos por produto, filial fiscal e UF (`increase_percent`) |
| `product_stocks`, `stock_sync_state` | Saldo por produto e filial (1 e 3) e horário do último retrato de cada filial |
| `customers` | Clientes do e-commerce; `external_id` é o CODCLI; `registration_status` `pending` ou `approved` |
| `customer_commercial_conditions` | Região, filiais, planos liberados (JSON com `code`, `label`, `priceTable`, `days`), crédito, títulos e pedidos em aberto, bloqueio, isenção, fornecedores restritos |
| `customer_carts`, `customer_cart_items` | Carrinho salvo no servidor |
| `customer_favorites` | Favoritos |
| `orders` | Pedidos (venda e bonificação), vínculo com o WinThor, status, estado do envio |
| `order_items` | Itens com preço unitário, total, brinde, campanha, preço de tabela e acréscimo aplicado |
| `order_coupons` | Cupom usado no pedido (cópia dos valores no momento da compra) |
| `order_email_outbox` | Fila de e-mails por pedido e etapa |
| `coupons`, `coupon_targets` | Cupons e seus alvos (produtos, fornecedores ou seções) |
| `discount_campaigns`, `discount_campaign_products`, `discount_campaign_customers` | Campanhas e produtos ligados a elas |
| `banners`, `site_featured_products`, `institutional_page`, `supplier_logos` | Conteúdo da loja mantido pela gestão |
| `staff_users`, `staff_sessions`, `sessions` | Usuários internos e sessões em cookie |
| `product_sync_runs` | Registro das cargas completas de produtos |
| `sales` | Base do ranking "Mais vendidos" |
| `app_settings`, `catalog_categories`, `product_categories` | Configurações e estruturas antigas de categoria (desativadas) |

### Colunas de `orders` ligadas ao WinThor

| Coluna | Significado |
|---|---|
| `status` | Status para o cliente: `analysis`, `released`, `sent`, `delivered`, `cancelled` |
| `sale_type` | 1 venda, 5 bonificação |
| `parent_order_id` | Na bonificação, o pedido de venda de origem |
| `payment_plan`, `payment_plan_label` | Código e nome do plano escolhido (`bonificacao` na bonificação) |
| `charging_code`, `charging_label` | Cobrança derivada do plano: DH Dinheiro ou BK Boleto |
| `stock_branch` | Filial de estoque usada no pedido |
| `winthor_order_number` | NUMPED (único) |
| `winthor_status_code`, `winthor_status_label`, `winthor_status_checked_at` | Posição real no WinThor e horário da última consulta |
| `winthor_delivery_date`, `winthor_released_at`, `winthor_invoiced_at` | DTENTREGA, liberação e faturamento lidos do WinThor |
| `winthor_entered_at`, `winthor_entered_by_staff_user_id` | Quando e por quem o NUMPED foi gravado (vazio quando foi a integração automática) |
| `winthor_send_status`, `winthor_send_error`, `winthor_send_started_at` | Estado do envio automático: `sending`, `sent` ou `error` (com a mensagem) |
| `cancelled_at`, `cancelled_by` | Cancelamento: `Cliente`, nome do usuário da gestão ou `Sistema comercial` |

## Ambiente local

```bash
npm install
npm run dev
```

Abre a loja em `http://localhost:5173` (Vite) com a API em `http://localhost:3000`. Sem `DATABASE_URL` o servidor usa um PostgreSQL em memória (pg-mem) carregado com `server/seed-data.json`. O pg-mem não executa algumas consultas de catálogo e preço, então regras de preço são testadas com testes unitários das funções. Para um banco local persistente, use `docker compose up -d` e `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/omega_ecommerce`.

Não existe banco de testes do WinThor. Testes de envio e cancelamento de pedidos são feitos em produção, com o cliente de teste 64802, e o pedido é cancelado logo depois. Veja [Integração com o WinThor](integracao-winthor.md#testes-em-produção).

## Implantação

- **E-commerce:** cada push na branch `main` gera build e implantação automáticos no Railway (`npm run build`, `npm run start`).
- **API Ômega:** não é repositório git. Alterações exigem cópia de segurança em `C:\Repos\api\_backup\` e reinício da tarefa agendada como administrador. O `.env` da rota de pedidos é relido a cada pedido; ligar ou desligar o envio não exige reinício.
- **DAGs:** a cópia em `airflow/dags/` não é instalada sozinha. Após mudar uma DAG, copie o arquivo para `~/airflow/dags` no WSL. Os scripts Python são lidos direto de `C:\Repos\e-commerce\scripts`, então mudanças neles valem na próxima execução.
