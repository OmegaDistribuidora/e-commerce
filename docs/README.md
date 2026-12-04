# Documentação do e-commerce Ômega

Documentação de funcionamento do e-commerce B2B da Ômega Distribuidora, das sincronizações com o WinThor e da integração de pedidos. Os documentos descrevem o comportamento do código atual. Quando a regra mudar, atualize o documento junto com o código.

## Índice

| Documento | Conteúdo |
|---|---|
| [Arquitetura](arquitetura.md) | Peças do sistema, onde cada uma roda, como conversam, variáveis de ambiente e tabelas |
| [Clientes, acesso e perfis](clientes-e-acesso.md) | Primeiro acesso, cadastro novo, aprovação pela equipe, login, perfis da gestão |
| [Catálogo, preços, estoque e crédito](catalogo-precos-estoque.md) | Preço por região e plano, acréscimo de isentos, estoque, crédito, campanhas e cupons |
| [Pedidos](pedidos.md) | Checkout, pedido de bonificação, status, barra de progresso, previsão de entrega, cancelamento e e-mails |
| [Integração de pedidos com o WinThor](integracao-winthor.md) | Envio automático e cancelamento pela API Ômega e pela API oficial do WinThor (WTA), conferências e limites conhecidos |
| [Sincronizações (Airflow)](../airflow/README.md) | DAGs de produtos, preços, condições comerciais e estoque |
| [Operação e suporte](operacao.md) | Rotina de conferência, problemas comuns e como resolver, segurança e pendências |

## Visão geral em um parágrafo

O cliente navega no catálogo, entra com e-mail e senha (Supabase Auth), monta o carrinho e finaliza o pedido. O servidor recalcula tudo: preço da região e do plano, acréscimo de cliente isento, campanhas, cupom, crédito e estoque. O pedido é gravado no PostgreSQL do Railway e enviado sozinho ao WinThor, em segundo plano, pela API Ômega. A API Ômega roda no servidor da empresa e grava o pedido pela API oficial do WinThor (WTA). O número do pedido no WinThor (NUMPED) volta para o e-commerce. A partir daí o status é lido do WinThor a cada poucos minutos e aparece para o cliente como **Em análise → Liberado → Enviado → Entregue** (ou **Cancelado**). Produtos, preços, condições comerciais e estoque vêm do WinThor pelas DAGs do Airflow, a cada minuto.

## Glossário

| Termo | Significado |
|---|---|
| WinThor | ERP da TOTVS usado pela Ômega (banco Oracle) |
| CODCLI | Código do cliente no WinThor; no e-commerce fica em `customers.external_id` |
| NUMPED | Número do pedido no WinThor; no e-commerce fica em `orders.winthor_order_number` |
| Posição | Situação do pedido no WinThor (`PCPEDC.POSICAO`): B Bloqueado, L Liberado, M Montado, F Faturado, C Cancelado |
| Plano de pagamento | `PCPLPAG`; define o prazo e qual tabela de preço (`PTABELA1` a `PTABELA7`) se usa |
| Cobrança | `PCCOB`; o e-commerce usa DH (Dinheiro), BK (Boleto) e BNF (Bonificação) |
| Região | Região de preço do cliente (`PCTABPR.NUMREGIAO`) |
| Isento | Cliente com `PCCLIENT.IEENT = 'ISENTO'`, que paga um acréscimo tributário sobre o preço |
| Bonificação | Pedido com tipo de venda 5 (itens grátis), plano 8 e cobrança BNF |
| API Ômega | API própria (FastAPI) em `C:\Repos\api`, publicada em `https://apiomega.williamfmarinho.com.br` |
| WTA | Servidor da API oficial do WinThor (`winthor-pedido-venda`), acessado só pela rede interna |
| RCA 3068 | Vendedor "VENDEDOR E-COMMERCE", usado quando o cliente não tem vendedor 1 ativo, sem indicação, ou quando o WinThor recusa o vendedor escolhido |
| Código de indicação | `OMEGA-<código do vendedor>` ou só o código, digitado no checkout; a venda vai para esse vendedor |
