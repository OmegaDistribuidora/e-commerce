# Pedidos

## Fechamento do pedido (checkout)

O cliente escolhe **só o plano de pagamento**. A forma de cobrança não é escolhida: ela sai do plano.

| Plano | Cobrança gravada e enviada ao WinThor |
|---|---|
| À vista (`days = 0`; em cargas antigas sem prazo, nome com "VISTA") | DH – Dinheiro |
| A prazo (`days > 0`) | BK – Boleto |
| Bonificação (pedido separado, plano 8) | BNF – Bonificação |

Não existe boleto à vista nem cheque.

`POST /api/orders` faz tudo em **uma transação**, nesta ordem:

1. Confere a sessão: cliente aprovado. Usuário interno não compra.
2. Lê as condições comerciais com trava. Recusa se não existirem, se tiverem mais de 45 minutos ou se o cliente estiver bloqueado.
3. Confere se o plano escolhido está liberado ao cliente e deriva a cobrança.
4. Recalcula os itens: preço da região e do plano, acréscimo de isento, múltiplo de venda, fornecedores restritos, campanhas e brindes. Depois aplica o cupom. O código de indicação, se houver, é conferido de novo na API Ômega antes de abrir a transação.
5. Recusa subtotal abaixo do pedido mínimo do plano escolhido (`PCPLPAG.VLMINPEDIDO`; veja [Pedido mínimo](catalogo-precos-estoque.md#pedido-mínimo)) e total acima do crédito disponível.
6. Trava o checkout da filial de estoque e confere o saldo de todos os itens, inclusive brindes.
7. Separa os itens: **pagos** (valor maior que zero) e **grátis** (brindes de campanha ou itens zerados por desconto).
8. Grava o pedido de venda (`status = 'analysis'`, `sale_type = 1`) com os itens pagos, o plano, a cobrança e a filial.
9. Se houver itens grátis, grava o pedido de bonificação; veja abaixo.
10. Grava o cupom usado, coloca o e-mail "Pedido recebido" na fila e esvazia o carrinho.
11. `COMMIT`. Só depois do commit o envio ao WinThor começa em segundo plano; veja [Integração com o WinThor](integracao-winthor.md).

A resposta volta na hora, sem esperar o WinThor. O cliente vê a confirmação com o total, o plano, a cobrança e, se houver, o aviso de que os itens grátis seguem num pedido de bonificação.

## Código de indicação

Abaixo do cupom, o cliente pode digitar um código de indicação no formato `OMEGA-<código do vendedor>` (por exemplo `OMEGA-888`) ou só o código do vendedor (`888`). Depois de aplicado, o campo mostra sempre `OMEGA-888`.

- Ao aplicar (botão, Enter ou ao sair do campo), o e-commerce consulta a API Ômega (`GET /v1/winthor/vendedores/{codusur}`) e mostra "Vendedor responsável pela indicação: Nome".
- Vale só vendedor ativo: `PCUSUARI.BLOQUEIO = 'N'`, sem `DTTERMINO` e sem `DTEXCLUSAO`. O 3068 não vale como indicação.
- Código inválido mostra "Código de indicação inválido..." e o campo é limpo para digitar de novo. O pedido não fecha com um código digitado e não aplicado.
- A consulta exige cliente logado e aprovado e tem limite de 20 tentativas a cada 15 minutos.
- O código vale só para aquele pedido (não fica no cadastro). Ele é gravado no pedido (`orders.referral_seller_code` e `referral_seller_name`) e a venda vai para esse vendedor no WinThor. Veja [Vendedor do pedido](integracao-winthor.md#vendedor-do-pedido).

### Aba Indicação (gestão)

ADMIN e COMERCIAL veem, em **Comercial → Indicação**, o ranking dos vendedores por total vendido com indicação ("888 - Nome - R$ total - N pedidos"), com filtro de período (30 dias, 90 dias, 12 meses ou todo o período).

- Contam só vendas (`sale_type = 1`) não canceladas; a bonificação não entra.
- Ao clicar no vendedor, aparecem os últimos 30 pedidos com o código dele, inclusive cancelados, com o vendedor que cada pedido recebeu no WinThor. Se o WinThor recusou o vendedor indicado e o pedido foi para o 3068, isso aparece no pedido.

## Pedido de bonificação

Itens grátis nunca vão no mesmo pedido que os itens pagos. Eles formam outro pedido:

- `sale_type = 5`, `payment_plan = 'bonificacao'`, total 0;
- `parent_order_id` aponta para o pedido de venda;
- no WinThor entra como tipo de venda 5, plano 8 (BONIFICAÇÃO) e cobrança BNF, com preço de venda igual ao preço de tabela;
- é enviado ao WinThor **depois** do pedido de venda, e só se a venda tiver recebido NUMPED;
- não pode ser cancelado sozinho: é cancelado junto com o pedido de venda, e antes dele;
- não gera e-mail próprio: os itens grátis aparecem no e-mail do pedido de venda;
- o cliente vê os itens com o total "Grátis", e a gestão vê a etiqueta **Bonificação**.

> **Limite conhecido:** no WinThor, a bonificação não fica ligada à venda (as colunas `NUMPEDBNF` da venda e `NUMPEDTV1` da bonificação ficam vazias), porque a API oficial não tem campo para isso. Pela mesma razão, a bonificação entra **liberada** mesmo quando a venda entra bloqueada: a API ignora a posição pedida. A equipe deve conferir na rotina 336 as bonificações de clientes cuja venda ficou bloqueada. Detalhes em [Integração com o WinThor](integracao-winthor.md#limites-conhecidos).

## Status do pedido

O e-commerce tem cinco status. O cliente nunca vê nomes de tabelas, colunas, posições ou do sistema comercial; vê só estes nomes.

| Status (`orders.status`) | Cliente vê | Quando |
|---|---|---|
| `analysis` | Em análise | Pedido recebido, ainda sem NUMPED, ou com NUMPED na posição B (bloqueado) ou outra posição ainda não liberada |
| `released` | Liberado | Posição L (liberado) ou M (montado) no WinThor |
| `sent` | Enviado | Pedido faturado (data ou número de nota, ou posição F) |
| `delivered` | Entregue | O carregamento do pedido foi fechado (`PCCARREG.DTFECHA` preenchida) |
| `cancelled` | Cancelado | Cancelado no e-commerce, posição C no WinThor ou pedido que sumiu da `PCPEDC` |

A conversão da posição para o status é feita na API Ômega (`normalize_order_status` em `C:\Repos\api\app\winthor.py`), nesta prioridade: cancelado → entregue → enviado → liberado → em análise. Se a API devolver um status que o e-commerce não conhece, o status atual é mantido.

A gestão vê também a **posição real** do WinThor (Bloqueado, Liberado, Montado, Faturado, Entregue, Cancelado), o NUMPED, quem gravou o NUMPED e o estado do envio automático.

### Pedido que some do WinThor

No WinThor, pedido cancelado pode ser removido da `PCPEDC`. Se um pedido que já tinha NUMPED não é mais encontrado, o e-commerce o marca como cancelado com `cancelled_by = 'Sistema comercial'`.

### Atualização do status

- **Em segundo plano:** a cada minuto, o servidor busca até 100 pedidos com NUMPED, nos status em análise, liberado ou enviado, que não são consultados há mais de 3 minutos (`ORDER_STATUS_CACHE_MINUTES`). Consulta todos de uma vez na API Ômega (`/v1/winthor/pedidos/status`).
- **Ao abrir a lista:** a lista do cliente e a da gestão também consultam os pedidos com mais de 3 minutos sem consulta.
- Pedidos cancelados nunca mais são consultados. Pedidos entregues saem da consulta em segundo plano e só são conferidos de novo quando a lista é aberta.
- Se a API Ômega ou o WinThor estiverem fora do ar, a lista mostra o último status guardado e tenta de novo depois. Nada falha para o cliente.
- Cada consulta grava também a data de entrega do WinThor (DTENTREGA), a data de liberação e a data de faturamento.

## Barra de progresso

Cada pedido mostra uma barra **Em análise → Liberado → Enviado → Entregue** (`src/OrderProgress.tsx`). Em telas estreitas (até 640 px), ela fica na vertical.

| Etapa | Data mostrada (horário de Brasília) |
|---|---|
| Em análise | Data e hora do pedido |
| Liberado | Data e hora da liberação no WinThor (sem data de liberação, a data em que o pedido foi registrado no WinThor) |
| Enviado | Data e hora do faturamento |
| Entregue | A previsão de entrega ("Previsão 05/12"); depois de entregue, a mesma data sem "Previsão" |

A etapa atual fica destacada. Pedido cancelado mostra as etapas alcançadas, depois um marcador **Cancelado** com a data do cancelamento, e as etapas seguintes apagadas.

## Previsão de entrega

- Só aparece depois que o pedido tem NUMPED.
- Previsão = `PCPEDC.DTENTREGA` + **2 dias úteis** (pula sábado e domingo; feriados não são considerados).

## Histórico de pedidos do WinThor

Na área do cliente, abaixo dos pedidos do e-commerce, aparecem também os pedidos feitos fora da loja (por RCA, telefone etc.), lidos pela API Ômega (`/v1/winthor/clientes/pedidos`) em páginas de 50. Pedidos do e-commerce não aparecem duplicados. Esses pedidos não podem ser cancelados pela loja. O histórico fica em cache por 1 hora.

## Cancelamento

Quem pode cancelar:

- o **cliente**, em Meus pedidos (`POST /api/orders/:id/cancel`);
- **ADMIN** e **COMERCIAL**, na gestão (`POST /api/staff/orders/:id/cancel`).

Quando o botão aparece (`canCancel`):

| Situação do pedido | Pode cancelar? |
|---|---|
| Sem NUMPED, em análise | Sim (cancela só no e-commerce) |
| Com NUMPED, posição B (bloqueado) ou L (liberado) | Sim (cancela no WinThor e no e-commerce) |
| Posição M (montado), faturado, entregue ou já cancelado | Não |
| Envio ao WinThor em andamento | Não (o cliente tenta de novo em instantes) |
| Pedido de bonificação | Não sozinho: é cancelado junto com a venda |

Ordem do cancelamento (`cancelOrder` em `server/index.js`):

1. Confere de novo as regras acima no banco.
2. Para cada bonificação ligada: se tem NUMPED, cancela no WinThor; depois marca como cancelada no e-commerce.
3. Se a venda tem NUMPED, cancela no WinThor.
4. Marca a venda como cancelada, grava quem cancelou e coloca o e-mail "Pedido cancelado" na fila.

No WinThor, a API Ômega lê a posição **na hora** e só cancela se for B ou L. Se o pedido já tiver avançado (por exemplo, montado entre a abertura da tela e o clique), o cancelamento é recusado e nada muda no e-commerce.

Mensagens quando o WinThor recusa:

- o **cliente** vê: "Não foi possível cancelar este pedido. Fale com a equipe Ômega.";
- a **gestão** vê o motivo técnico (por exemplo "O pedido ja esta Montado e nao pode mais ser cancelado.").

O motivo gravado no WinThor é "Cancelado pelo cliente no e-commerce" ou "Cancelado pela equipe no e-commerce".

Pedido cancelado deixa de consumir crédito e estoque na hora e não pode mais receber NUMPED.

## NUMPED manual (quando o envio automático falha)

Se o envio automático falhar, o pedido fica **Em análise**, sem NUMPED. Na gestão aparece: "O envio automático ao WinThor falhou: (motivo). Digite o pedido no WinThor e informe o NUMPED abaixo."

1. A equipe digita o pedido no WinThor (rotina 316).
2. Informa o NUMPED no campo do pedido na gestão (`PUT /api/staff/orders/:id/winthor`).
3. O backend confere se o NUMPED existe no WinThor e grava o vínculo, a posição, as datas e quem informou.

O mesmo NUMPED não pode ser ligado a dois pedidos. Pedido cancelado não pode ser vinculado. Quando o envio automático deu certo, o campo some e aparece "Integrado automaticamente ao WinThor."

Pedidos feitos antes da integração automática (sem cobrança gravada) não são enviados sozinhos: são liberados só pelo NUMPED manual.

## E-mails de andamento

| Etapa | Assunto |
|---|---|
| Pedido criado | Pedido recebido |
| Liberado | Pedido liberado |
| Enviado | Pedido enviado |
| Entregue | Pedido entregue |
| Cancelado | Pedido cancelado |

- Cada pedido recebe no máximo um e-mail por etapa. Etapas só geram e-mail quando avançam: um pedido que volta de liberado para em análise não recebe outro e-mail.
- O e-mail lista os itens do pedido e da bonificação ligada, o desconto, o total, a condição de pagamento e um botão "Acompanhar meu pedido".
- A fila (`order_email_outbox`) é processada a cada 30 segundos, até 20 e-mails por vez, pelo Resend. Em caso de falha, tenta de novo com espera crescente (até 60 minutos) e com chave de idempotência, para nunca enviar duas vezes.
- Sem `RESEND_API_KEY`, os e-mails ficam na fila sem envio.
