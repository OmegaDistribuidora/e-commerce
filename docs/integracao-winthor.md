# Integração de pedidos com o WinThor

O e-commerce grava e cancela pedidos no WinThor **somente pela API oficial da TOTVS** (`winthor-pedido-venda`, no servidor WTA). Nenhuma tabela do WinThor é alterada diretamente. O caminho é sempre:

```
E-commerce (Railway) ──HTTPS──► API Ômega (servidor da empresa) ──HTTP rede interna──► WTA ──► WinThor
                                   │
                                   └── lê o Oracle do WinThor para conferir tudo antes de enviar
```

O e-commerce não alcança o WTA, que só existe na rede interna. A API Ômega é a ponte: ela confere o pedido contra o WinThor, chama o WTA e devolve o NUMPED.

## Envio automático

1. O cliente fecha o pedido. Depois do `COMMIT`, o servidor agenda o envio em segundo plano (`autoSendOrderToWinthor`). O cliente não espera.
2. `sendOrderToWinthor` **reserva** o pedido: muda `winthor_send_status` para `sending`, desde que ele esteja em análise, sem NUMPED e sem outro envio em andamento. Um envio parado há mais de 5 minutos pode ser reservado de novo. Isso impede dois envios do mesmo pedido.
3. `buildWinthorSendRequest` monta o pedido (formato abaixo).
4. O e-commerce chama `POST /v1/winthor/pedidos/enviar` na API Ômega, com a chave `X-Order-API-Key`. O tempo limite é de 150 segundos.
5. Com o NUMPED de volta, o e-commerce confere o pedido na consulta de status (`linkOrderToWinthor`), grava NUMPED, posição, datas e status, e marca `winthor_send_status = 'sent'`.
6. Se a venda recebeu NUMPED, a bonificação ligada (se houver) é enviada do mesmo jeito.
7. Em qualquer falha: `winthor_send_status = 'error'` e a mensagem em `winthor_send_error`. O pedido continua **Em análise** e aparece na gestão com o motivo e o campo para informar o NUMPED manual ([Pedidos](pedidos.md#numped-manual-quando-o-envio-automático-falha)).

Não há nova tentativa automática depois de um erro. A falha fica visível para a gestão, que resolve pelo NUMPED manual.

### O que o e-commerce envia

```json
{
  "hubId": "ECOMMERCE-123",
  "customerId": 64802,
  "branchId": "1",
  "warehouseBranchId": "1",
  "saleType": 1,
  "paymentPlanId": 12,
  "chargingId": "BK",
  "observation": "ECOM 123",
  "items": [{ "productId": 15220, "quantity": 12, "sellPrice": "2.740000" }]
}
```

| Campo | Origem |
|---|---|
| `hubId` | `ECOMMERCE-<id do pedido no e-commerce>`. É gravado no WinThor em `PCPEDC.NUMPEDHUBE` e evita duplicidade |
| `customerId` | CODCLI do cliente |
| `branchId` | Filial fiscal do cliente (1 ou 3); sem ela, a filial de estoque |
| `warehouseBranchId` | Filial de estoque do pedido |
| `saleType` | 1 venda, 5 bonificação |
| `paymentPlanId` | Plano escolhido; na bonificação, o plano 8 (`OMEGA_BONUS_PLAN_CODE`) |
| `chargingId` | DH ou BK (derivada do plano); na bonificação, BNF |
| `observation` | `ECOM <id>` (o WinThor aceita no máximo 25 caracteres) |
| `items[].sellPrice` | Preço unitário final: total da linha menos a parte do cupom, dividido pela quantidade, com o acréscimo de isento já incluído. Na bonificação vai `0` e a API usa o preço de tabela |

Pedidos sem cobrança gravada ou com plano não numérico (anteriores à integração) são recusados com "Pedido anterior às regras de envio automático: libere digitando o NUMPED".

### O que a API Ômega confere antes de enviar

Tudo é lido do WinThor na hora (`load_context` e `build_wta_payload` em `C:\Repos\api\app\pedido_venda.py`). Qualquer falha recusa o pedido sem chamar o WTA:

| Conferência | Mensagem de recusa |
|---|---|
| Cliente existe, não excluído, sem bloqueio, com região de preço | "Cliente nao encontrado / excluido / bloqueado / sem regiao de preco no WinThor." |
| Plano existe e está ativo | "Plano de pagamento inexistente ou inativo." |
| Bonificação só no plano de bonificação; plano de bonificação só em bonificação | "Bonificacao deve usar o plano de bonificacao." |
| Plano liberado ao cliente (`PCPLPAGCLI` ou plano principal) | "Plano de pagamento nao liberado para o cliente." |
| DH só à vista; BK só a prazo | "Dinheiro so pode ser usado em plano a vista." / "Boleto nao pode ser usado em plano a vista." |
| Produto com `ENVIAECOMMERCE = 'S'`, fora de linha não (`OBS2 <> 'FL'`), com código auxiliar (EAN) | "Produto X inexistente ou fora do catalogo." / "sem codigo auxiliar." |
| Preço de tabela positivo na região do cliente | "Produto X sem preco na regiao do cliente." |
| Isento: tributação da filial e UF existe | "Produto X sem tributacao para cliente isento nesta filial/UF." |
| Venda: preço maior que zero e nunca acima da tabela (tolerância de 1 centavo) | "com preco zerado em venda normal." / "com preco acima da tabela." |
| Desconto por item até `ORDER_MAX_DISCOUNT_PERCENT` (60%) | "com desconto acima do limite." |
| Total até `ORDER_MAX_TOTAL` (R$ 100.000) | "Pedido acima do valor maximo permitido para envio automatico." |

### O que a API Ômega manda ao WTA

`POST /api/wholesale/v1/orders/` com:

- `orderIdHube` e `orderIdMktplace` = `hubId`;
- `saleOrigin` = `W` (web);
- `seller` = vendedor escolhido pela API Ômega (veja [Vendedor do pedido](#vendedor-do-pedido));
- `permissions.acceptOrderWithoutTax` = `false`;
- por item: `productSKUERPReferenceKey` = `<código auxiliar>-<código do produto>`, `quantity`, `sellPrice`, `tablePrice`, `discountValue` (diferença entre tabela e venda, quando houver), `warehouseBranchId` e `gift` = `false`.

O login no WTA (`/winthor/autenticacao/v1/login`, senha em MD5 maiúsculo) é feito a cada operação, e o logout no fim.

### Vendedor do pedido

A API Ômega escolhe o vendedor (`seller`) de cada pedido, nesta ordem:

| Situação | Vendedor | Motivo gravado no e-commerce |
|---|---|---|
| O cliente digitou um código de indicação válido (`OMEGA-<código>`) | O vendedor indicado | `preferred` |
| Sem indicação, e o `PCCLIENT.CODUSUR1` do cliente está ativo | O vendedor 1 do cliente | `customer` |
| Sem indicação e cliente sem `CODUSUR1` | 3068 | `no_customer_seller` |
| Sem indicação e vendedor 1 bloqueado, com término ou excluído | 3068 | `customer_seller_inactive` |
| Indicação que deixou de valer entre o checkout e o envio | 3068 | `preferred_invalid` |
| O WinThor **recusou** o pedido com o vendedor escolhido | 3068 (reenvio único) | `seller_refused` |

- **Vendedor ativo** = `PCUSUARI.BLOQUEIO = 'N'`, `DTTERMINO` vazia e `DTEXCLUSAO` vazia.
- **Reenvio com o 3068:** só acontece quando o WinThor recusa claramente (o pedido não entrou). Quando a resposta do WTA se perde, não há reenvio: a API procura o pedido pelo `NUMPEDHUBE`, como antes, para nunca duplicar.
- **Bonificação:** vai para o mesmo vendedor que a venda recebeu (o e-commerce manda esse vendedor como `preferredSeller`).
- **Número do pedido:** sai da sequência do vendedor (`PCUSUARI.PROXNUMPED`). Pedidos do vendedor 311, por exemplo, ficam com NUMPED 311xxxxxx.
- A gestão vê, em cada pedido, a indicação e o vendedor usado no WinThor, com o motivo.

### Como achar os pedidos do e-commerce no WinThor

Como o vendedor agora varia, **não filtre pelo RCA 3068**. Use o identificador que o e-commerce grava em todo pedido:

```sql
SELECT * FROM pcpedc WHERE numpedhube LIKE 'ECOMMERCE-%';

-- PCMOV não tem coluna de origem: ligue pelo número do pedido
SELECT m.* FROM pcmov m JOIN pcpedc p ON p.numped = m.numped WHERE p.numpedhube LIKE 'ECOMMERCE-%';
```

`ORIGEMPED = 'W'` continua sendo gravado. Em dezembro de 2026, os únicos pedidos com W eram os do e-commerce (os demais são F, força de vendas, e T, telemarketing), mas W significa apenas "web" e pode ser usado por outra integração no futuro.

### Proteção contra duplicidade

- Antes de enviar, a API procura `PCPEDC.NUMPEDHUBE = hubId` do mesmo cliente. Se encontrar, devolve `{"status": "existing", "numped": ...}` sem enviar de novo.
- Se a resposta do WTA se perder (tempo esgotado, erro de rede ou HTTP 5xx), a API procura o pedido de novo. Se ele entrou, devolve `created` com o NUMPED; se não entrou, devolve HTTP 502 "O WinThor nao confirmou o envio".
- A API processa **um pedido por vez** (trava interna). Um segundo pedido espera até 120 segundos e, depois disso, recebe HTTP 409.
- No e-commerce, a reserva `sending` impede dois envios do mesmo pedido, e o NUMPED é único na tabela `orders`.

### Cliente isento

Pela API, o WinThor **não aplica sozinho** o acréscimo de cliente isento; só a digitação pela rotina 316 aplica. Por isso:

- o e-commerce envia o `sellPrice` já com o acréscimo;
- a API Ômega calcula a tabela com o acréscimo (`PCTABTRIB` + `PCTRIBUT.PERACRESCISMOPF`, filial da nota e UF do cliente), arredondada em centavos, e envia no campo `tablePrice`;
- o WinThor grava `PTABELA` e `PVENDA` com o acréscimo e `PERDESC` 0, igual a um pedido digitado na 316.

Teste que confirmou o comportamento: pedido 3068000026 (cancelado), tabela 2,61 + 5% = 2,74, gravado com `PTABELA` 2,74, `PVENDA` 2,74 e `PERDESC` 0.

### Posição em que o pedido entra

O próprio WinThor decide se o pedido entra **Bloqueado (B)** ou **Liberado (L)**, pelas regras de bloqueio dele. Por exemplo, desconto sem política cadastrada na rotina 561 bloqueia o pedido. O e-commerce mostra B como **Em análise** e L como **Liberado**. Pedidos da API aparecem no WinThor com emitente 8888.

## Cancelamento no WinThor

O e-commerce chama `POST /v1/winthor/pedidos/cancelar` com `numped`, `customerId`, `hubId` e `reason`. A API Ômega:

1. Lê o pedido na `PCPEDC` na hora, dentro da mesma trava do envio.
2. Pedido ausente da `PCPEDC` ou já cancelado → responde `already_cancelled`, e o e-commerce trata como cancelado.
3. Pedido de outro cliente, ou com `NUMPEDHUBE` diferente do `hubId` → recusa (HTTP 409).
4. Posição diferente de B ou L → recusa (HTTP 409): "O pedido ja esta montado / faturado e nao pode mais ser cancelado."
5. Chama o WTA: `DELETE /api/wholesale/v1/orders/?id=<numped>&sendMessageRca=false&reasonCancellation=<motivo>`.
6. Lê a `PCPEDC` de novo. Se o pedido ainda existe e não está cancelado, responde HTTP 502 "O WinThor nao confirmou o cancelamento", e o e-commerce **não** marca como cancelado.

Como o e-commerce usa a resposta ([Pedidos](pedidos.md#cancelamento)): a bonificação é cancelada primeiro e a venda depois. Se o WinThor recusar, nada muda no e-commerce. O cliente vê uma mensagem genérica, e a gestão vê o motivo.

## Consulta de status

`POST /v1/winthor/pedidos/status` (chave de leitura `X-API-Key`) recebe a lista de NUMPEDs e devolve, por pedido: posição, nome real da posição, status normalizado, previsão (`DTENTREGA`), data de registro, de liberação, de faturamento e de cancelamento, e o indicador de entregue (`PCCARREG.DTFECHA` do carregamento). Veja [Pedidos](pedidos.md#status-do-pedido) para a conversão.

## Configuração

### E-commerce (Railway)

| Variável | Uso |
|---|---|
| `OMEGA_API_URL` | Endereço da API Ômega |
| `OMEGA_API_KEY` | Chave de leitura (status, cadastro, histórico) |
| `OMEGA_ORDER_API_KEY` | Chave exclusiva de envio e cancelamento (mínimo 32 caracteres). Sem ela, todo envio falha com "O envio de pedidos ao WinThor não está configurado" |
| `OMEGA_BONUS_PLAN_CODE` | Plano da bonificação (padrão 8) |

### API Ômega (`C:\Repos\api\.env`)

O `.env` é relido a cada pedido: ligar ou desligar o envio não exige reiniciar a API.

| Variável | Uso |
|---|---|
| `ORDER_SUBMISSION_ENABLED` | `true` liga envio e cancelamento; qualquer outro valor desliga (HTTP 503) |
| `ORDER_API_KEY` | Mesma chave de `OMEGA_ORDER_API_KEY` |
| `WTA_URL` | Endereço do WTA (padrão `http://10.85.113.33`) |
| `WTA_LOGIN`, `WTA_PASSWORD_MD5` | Usuário do WinThor usado pela integração e a senha em MD5 maiúsculo |
| `ORDER_SELLER_CODE` | Vendedor padrão, usado quando não há vendedor do cliente ou indicação válida (padrão 3068) |
| `ORDER_BONUS_PLAN`, `ORDER_BONUS_CHARGING` | Plano e cobrança da bonificação (padrão 8 e BNF) |
| `ORDER_MAX_TOTAL`, `ORDER_MAX_DISCOUNT_PERCENT` | Limites por pedido (padrão 100000 e 60) |
| `ORDER_WTA_TIMEOUT_SECONDS` | Tempo limite de cada chamada ao WTA (padrão 90) |

**Desligar a integração em emergência:** troque `ORDER_SUBMISSION_ENABLED` para `false` no `.env` da API Ômega. Os pedidos novos continuam sendo aceitos pela loja, ficam com erro de envio e são liberados pelo NUMPED manual. O cancelamento de pedidos com NUMPED também fica desligado.

## Registro (log)

Cada tentativa de envio e de cancelamento fica em `C:\Repos\api\logs\pedidos-api.jsonl`, uma linha JSON por evento, sem senha nem token: `hubId`, cliente, resultado (`created`, `existing`, `cancelled`, `already_cancelled`) ou motivo da recusa. No WinThor, a tabela `PCLOGPEDIDOAPI` registra as operações de inclusão (I) e cancelamento (C) feitas pela API.

## Testes em produção

Não existe banco de testes do WinThor. Testes de envio e cancelamento seguem este cuidado:

1. Usar o cliente de teste **64802**.
2. Fazer cada teste com autorização explícita, um de cada vez.
3. Cancelar o pedido logo depois, pela própria API, conferindo antes o `hubId` e o cliente.
4. Conferir que o pedido saiu da `PCPEDC` e que a `PCLOGPEDIDOAPI` registrou a inclusão e o cancelamento.

Testes automatizados da API Ômega: `C:\Repos\api\tests\test_pedido_venda.py` (regras de montagem, isento, bonificação e cancelamento, sem WinThor).

## Limites conhecidos

| Limite | Efeito | Contorno atual |
|---|---|---|
| A API oficial não tem campo para ligar venda e bonificação (`NUMPEDBNF` / `NUMPEDTV1`) | No WinThor, os dois pedidos ficam sem vínculo | O vínculo existe só no e-commerce (`parent_order_id`). Gravar direto nas tabelas do WinThor foi descartado |
| A API oficial ignora a posição pedida (`orderStatus: "B"` entra L; teste 3068000036) | A bonificação pode entrar liberada mesmo com a venda bloqueada | A equipe confere na rotina 336. Alternativa avaliada e adiada: segurar a bonificação no e-commerce até a venda ser liberada |
| Sem nova tentativa automática após erro de envio | Pedido com erro fica em análise | Gestão informa o NUMPED manual |
| Usuário da integração é pessoal | Pedidos ficam ligados ao usuário pessoal no WTA | Recomendado criar um usuário próprio de integração no WinThor |
