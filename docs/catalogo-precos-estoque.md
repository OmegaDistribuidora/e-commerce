# Catálogo, preços, estoque e crédito

Todas as regras deste documento são aplicadas **no servidor**. A tela só mostra o resultado. O mesmo cálculo é refeito no catálogo, na página do produto, nos favoritos, no carrinho, na cotação (`POST /api/customer/quote`) e no fechamento do pedido (`POST /api/orders`).

## Catálogo

- Entram no catálogo somente produtos com `PCPRODUT.ENVIAECOMMERCE = 'S'`. Se o produto deixar de ter `S`, ele é inativado no e-commerce na próxima carga completa (até 6 minutos).
- A navegação usa só a hierarquia do WinThor: **Departamento → Seção → Produtos**. Não há categorias manuais.
- Todas as listagens (catálogo, mais vendidos, departamentos, busca, banners e campanhas) ordenam os produtos pelo número de pedidos distintos dos últimos 30 dias em todas as filiais, sem cancelados, bonificação e transferência.
- Fornecedores restritos ao cliente (`PCRESTRICAOVENDA`, por praça ou por cliente) somem do catálogo daquele cliente e são recusados no carrinho, na cotação e no pedido.
- Visitantes navegam sem preço. Usuários internos veem os preços de todas as regiões e planos na página do produto, além do estoque detalhado das filiais 1 e 3, mas não compram.
- Fotos de produtos e logos de fornecedores são enviadas na gestão (aba **Fotos**). O código no nome do arquivo identifica o cadastro: `16449.webp`, `16449_A.png` ou `nome-16449.webp`. A imagem é convertida no navegador para WEBP de até 1600 px e 5 MB.

## Preço por cliente

Cada cliente aprovado compra pelo preço da **sua região** na **tabela do plano escolhido**.

| Elemento | Origem no WinThor |
|---|---|
| Região de preço | `PCCLIENT.NUMREGIAOCLI`; se vazia, `PCPRACA.NUMREGIAO` da praça do cliente |
| Planos liberados | `PCPLPAGCLI` (CODCLI × CODPLPAG); sem linhas, vale `PCCLIENT.CODPLPAG`. Só planos ativos e que não são bonificação nem troca (`TIPOPRAZO <> 'B'`). O plano 54 (A VISTA DESCARREGO) nunca entra, para nenhum cliente |
| Pedido mínimo do plano | `PCPLPAG.VLMINPEDIDO` (sincronizado como `minOrder`) |
| Tabela de preço do plano | `PCPLPAG.NUMPR` (1 a 7 → `PCTABPR.PTABELA1` a `PTABELA7`) |
| Prazo do plano | `PCPLPAG.NUMDIAS` (sincronizado como `days`; 0 = à vista) |
| Preço | `PCTABPR` da região, coluna da tabela do plano. O e-commerce guarda uma linha por região e produto (`region_prices`), não por cliente |

- No catálogo e na página do produto aparece o **menor preço positivo** entre as tabelas dos planos liberados ao cliente.
- No checkout o cliente escolhe o plano. A cotação calcula o total de **todos** os planos liberados, e a tela mostra o total de cada um. Sem escolha, o plano selecionado é o de menor total.
- Produto sem preço positivo na região e na tabela do plano aparece como indisponível. No carrinho, ele impede o fechamento com a mensagem "está sem preço para o seu cadastro. Remova-o do carrinho".
- Cliente pendente de aprovação ou ainda sem condições sincronizadas não vê preço e não finaliza pedido.
- Cliente com `PCCLIENT.BLOQUEIO` diferente de `N` não cota nem finaliza pedido ("Seu cadastro está bloqueado para compras").

### Cliente isento (acréscimo tributário)

Clientes com `PCCLIENT.IEENT = 'ISENTO'` pagam um acréscimo sobre o preço de tabela, como na digitação pela rotina 316 do WinThor.

- O percentual é o `PCTRIBUT.PERACRESCISMOPF` da figura tributária do produto (`PCTABTRIB.CODST`), na filial fiscal do cliente (1 ou 3) e na UF de entrega. Ele é sincronizado para a tabela `product_tax_adjustments`.
- Filial fiscal: `PCCLIENT.CODFILIALNF`; se vazia, nesta ordem, `CODFILIALESTOQUE`, a filial do RCA e a filial do pedido mais recente.
- Preço final = `tabela × (1 + percentual/100)`, arredondado para 2 casas (arredondamento comercial: o terceiro decimal decide).
- Se a combinação produto/filial/UF não estiver sincronizada, o preço do isento fica **indisponível**. O sistema nunca cai no preço sem acréscimo, para não subfaturar.
- O pedido guarda, por item, o preço de tabela sem acréscimo (`table_unit_price`) e o percentual aplicado (`tax_increase_percent`). O preço enviado ao WinThor vai **com** o acréscimo; veja [Integração com o WinThor](integracao-winthor.md#cliente-isento).

### Múltiplo de venda

- A quantidade precisa ser múltiplo do múltiplo de venda do produto. O múltiplo usado é o da filial de estoque do cliente (`PCPRODFILIAL.MULTIPLO` das filiais 1 ou 3); sem ele, vale o do cadastro geral.
- Se o cadastro do cliente não permite venda por múltiplo, a quantidade precisa ser em caixa fechada (unidades por caixa).

## Campanhas

Campanhas são criadas na gestão (aba **Campanhas**) pelos perfis ADMIN, COMERCIAL e MARKETING. Campanhas antigas sincronizadas do WinThor ficam guardadas, mas não aparecem nem dão desconto.

| Campo | Opções |
|---|---|
| Tipo | `percent` (desconto percentual), `fixed` (valor fixo dividido entre os itens), `buy_get` ("compre X, leve Y": brindes) |
| Alcance | Produtos, seções ou fornecedores. Os vínculos com produtos são recalculados quando o catálogo muda |
| Mínimo | Em unidades somadas ou em caixas completas |
| Público | Todos, lista de clientes (CODCLI) e/ou lista de cidades |
| Período | Data inicial e final (horário de Brasília) |
| Brindes | Produtos e quantidades grátis. "Repetir" multiplica o brinde a cada mínimo atingido |

Regras de cálculo:

- Descontos de campanha **não se somam**: para cada produto vale a campanha que dá o maior desconto.
- Desconto fixo é dividido proporcionalmente entre os itens elegíveis.
- Brindes são calculados só a partir dos itens pagos. Se algum brinde da campanha estiver inativo ou for de fornecedor restrito ao cliente, a campanha não dá brinde.
- Brindes e itens que ficam com valor zero vão para um **pedido de bonificação separado**; veja [Pedidos](pedidos.md#pedido-de-bonificação).
- Brindes também precisam de estoque, como qualquer item.

## Cupons

Cupons são criados na gestão (aba **Cupons**) por ADMIN e COMERCIAL.

| Campo | Opções |
|---|---|
| Desconto | Percentual (até 100%) ou valor fixo |
| Alcance | Pedido inteiro, produtos, fornecedores ou seções |
| Limites | Usos totais, usos por cliente, só primeira compra |
| Período | Início e fim opcionais |

- O cupom é aplicado depois das campanhas, sobre o subtotal dos itens elegíveis, e nunca passa desse subtotal.
- Pedidos cancelados não contam no limite de uso.
- O pedido guarda uma cópia do cupom e do desconto (`order_coupons`). No envio ao WinThor, o desconto do cupom é **dividido proporcionalmente entre os itens**, e o último item recebe a sobra do arredondamento.

## Pedido mínimo

Cada plano de pagamento tem o seu pedido mínimo no WinThor (`PCPLPAG.VLMINPEDIDO`). Exemplos: A VISTA (1) R$ 200, A VISTA ESPECIAL (30) R$ 100, 28 DIAS (5) R$ 600.

- **No carrinho**, a barra de pedido mínimo e o botão "Finalizar pedido" usam o **menor** mínimo entre os planos liberados ao cliente. Quem tem os planos 1 e 30 vê R$ 100; quem só tem o plano 1 vê R$ 200.
- **No fechamento**, vale o mínimo do **plano escolhido**. A cotação abre no plano de menor total entre os que já atingem o próprio mínimo. A lista de planos mostra "mínimo R$ X" nos planos que ainda não foram atingidos.
- Se o cliente escolher um plano cujo mínimo é maior que o subtotal, aparece um aviso ("Pedido mínimo não atingido") com o valor que falta e dois botões: **Voltar ao carrinho** ou **Escolher outro plano**. O botão "Enviar pedido" fica desligado enquanto o mínimo do plano não for atingido.
- O mínimo é comparado com o **subtotal** (depois das campanhas e antes do cupom) e conferido de novo no servidor ao fechar o pedido.
- Plano sem mínimo sincronizado usa R$ 200,00 (`DEFAULT_MINIMUM_ORDER` em `server/index.js`). Mínimo 0 no WinThor significa sem mínimo.

## Estoque

- A DAG `ecommerce_estoque` lê `PCEST` das filiais 1 e 3 a cada minuto. Disponível = `QTESTGER − QTRESERV − QTBLOQUEADA`, nunca menor que zero.
- Cada cliente compra do estoque de uma filial (`stock_branch`): `PCCLIENT.CODFILIALESTOQUE`; se vazia, `CODFILIALNF`, a filial do RCA e a filial do pedido mais recente. Só 1 e 3 são aceitas. Sem filial determinável, o pedido não fecha até a próxima sincronização.
- Ao adicionar ao carrinho, há uma conferência antecipada (`POST /api/customer/stock-check`), que não reserva nada.
- No fechamento, o saldo é conferido de novo dentro da transação, com uma trava por filial para que dois checkouts ao mesmo tempo não vendam a mesma unidade.
- O saldo considerado desconta os pedidos do próprio e-commerce que ainda não estavam no WinThor quando o retrato de estoque foi tirado. Pedido cancelado deixa de descontar na hora.
- Se o retrato de estoque tiver mais de 5 minutos (`STOCK_MAX_AGE_MINUTES`), o pedido não fecha: "O estoque está sendo atualizado. Aguarde alguns minutos antes de finalizar o pedido."
- A loja nunca mostra a quantidade em estoque ao cliente; mostra só se é possível comprar.

## Crédito

```
Crédito disponível = LIMCRED
                   − títulos em aberto
                   − pedidos não faturados no WinThor
                   − pedidos do e-commerce ainda não considerados na última leitura do WinThor
```

- **LIMCRED:** `PCCLIENT.LIMCRED`.
- **Títulos em aberto:** `PCPREST` sem pagamento, sem cancelamento ou estorno e sem cobranças que não são dívida (DESD, ESTR, CANC, DEVP, DEVT, BNF, BNFT, BNFR, BNTR, BNRP, CRED).
- **Pedidos não faturados:** `PCPEDC` nas posições L, M, B e P, exceto bonificação e transferência.
- **Pedidos do e-commerce:** pedidos não cancelados sem NUMPED, ou ligados ao WinThor depois da última leitura das condições (para não contar duas vezes).
- O pedido não fecha se o total passar do crédito disponível.
- O pedido também não fecha se as condições comerciais do cliente tiverem mais de 45 minutos (`CUSTOMER_CONDITIONS_MAX_AGE_MINUTES`). Isso só acontece se a sincronização parar.
- Quando o cliente paga um título, o valor volta a ficar disponível na sincronização seguinte (até 1 minuto).
