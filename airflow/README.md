# Integração Airflow do e-Commerce

## DAG de produtos e preços

Copie `dags/dag_ecommerce_produtos.py` para a pasta de DAGs do Airflow.

Crie as Connections:

- `lancamentos_oracle_filial`: Oracle do WinThor já utilizado pelas DAGs atuais.
- `ecommerce_api`: use a URL pública do e-commerce no campo `Host` e o mesmo valor de `PRODUCT_SYNC_TOKEN` no campo `Password`.

Não é necessário habilitar acesso público ao PostgreSQL. A DAG envia os dados por HTTPS para uma rota autenticada da aplicação, e somente o servidor do Railway acessa o banco pela rede privada.

Neste ambiente, a task usa o Python do Windows e o Oracle Client já instalado para manter compatibilidade com o verificador de senha legado do WinThor. As credenciais das Connections são encaminhadas somente no ambiente do processo e não são gravadas em arquivos ou logs.

A DAG `ecommerce_produtos_precos` executa a cada minuto. Ela compara um retrato local e envia apenas produtos e preços alterados; a cada seis minutos faz uma reconciliação completa, que também inativa produtos e remove preços ausentes. Se a reconciliação falhar, ela é repetida na próxima execução. O estado local fica em `.sync-state/` e é atualizado somente após resposta bem-sucedida da API.

1. lê somente produtos da `PCPRODUT` com `ENVIAECOMMERCE = 'S'`; este é o único critério de entrada no catálogo;
2. lê os preços `PTABELA1` a `PTABELA7` da `PCTABPR` para as regiões em uso (1, 12 e a região de cada cliente aprovado);
3. sincroniza, para Ceará e filiais fiscais 1 e 3, o `CODST` da `PCTABTRIB` e o `PERACRESCISMOPF` da `PCTRIBUT`; clientes com `PCCLIENT.IEENT = 'ISENTO'` recebem esse acréscimo sobre o preço de sua região e plano;
4. insere produtos novos;
5. a API atualiza somente colunas cujo valor mudou (`IS DISTINCT FROM`);
6. na reconciliação completa, inativa no e-commerce produtos que deixaram de ter `ENVIAECOMMERCE = 'S'`;
7. preserva as fotos já cadastradas no e-commerce;
8. registra os totais em `product_sync_runs`;
9. atualiza código do fabricante, NCM, EAN, embalagem master e múltiplos de venda do cadastro geral e das filiais 1 e 3 (`PCPRODFILIAL.MULTIPLO`); o e-commerce aplica o múltiplo da filial de estoque do cliente, preservando a exigência de caixa fechada quando seu cadastro não permite múltiplos;
10. atualiza os planos de pagamento liberados, o `LIMCRED`, os títulos em aberto (`PCPREST` sem `DTPAG`, sem cancelamento/estorno e sem cobranças que não são dívida) e os pedidos não faturados (`PCPEDC` nas posições L, M, B e P, exceto bonificação e transferência) dos clientes aprovados;
11. sincroniza as restrições de fornecedor da `PCRESTRICAOVENDA` por praça e por cliente. O catálogo, a página do produto, o orçamento e o envio do pedido aplicam a mesma restrição no backend;
12. conta, por produto, os pedidos distintos dos últimos 30 dias (`PCPEDI` × `PCPEDC`, todas as filiais, sem cancelados, bonificação e transferência). Todas as listagens da loja — catálogo, mais vendidos, departamentos, busca, banners e campanhas — ordenam os produtos por esse número.

As campanhas são gerenciadas no e-commerce por Administrador, Comercial ou Marketing. A área do cliente mostra somente campanhas vigentes com pelo menos um produto permitido. Restrições de cliente, cidade e fornecedor são reaplicadas no catálogo, na campanha, na cotação e no fechamento do pedido. A DAG não envia campanhas.

O crédito disponível no checkout é `LIMCRED − títulos em aberto − pedidos não faturados no WinThor − pedidos do e-commerce que ainda não estavam no WinThor na última leitura`. Quando o cliente paga um título, o valor volta a ficar disponível na sincronização seguinte.

No Railway, crie `PRODUCT_SYNC_TOKEN` no serviço `e-commerce` com um valor longo e aleatório. Use exatamente o mesmo valor como senha da Connection `ecommerce_api` no Airflow. Não grave o token no arquivo da DAG.

Execute a DAG manualmente uma vez e confira os totais do log antes de habilitar o agendamento.

## DAG de estoque

Copie tambem `dags/dag_ecommerce_estoque.py` para a pasta de DAGs do Airflow. Ela reutiliza as mesmas Connections `lancamentos_oracle_filial` e `ecommerce_api` e executa `scripts/sync-ecommerce-stock.py` a cada minuto.

A carga de estoque e separada da carga completa para ser leve e frequente. Ela:

1. consulta apenas `PCPRODUT` e `PCEST` para as filiais 1 e 3;
2. mantem somente produtos com `ENVIAECOMMERCE = 'S'`;
3. calcula o saldo disponivel como `QTESTGER - QTRESERV - QTBLOQUEADA`, limitado a zero;
4. envia uma carga compacta por HTTPS para uma rota autenticada;
5. atualiza no PostgreSQL somente os produtos cujo saldo mudou e renova separadamente o horario do snapshot;
6. rejeita cargas vazias ou parciais antes de alterar o banco;
7. faz o checkout falhar de forma segura se o snapshot estiver ausente ou desatualizado.

Depois do estoque, o mesmo job consulta `GET /api/integrations/customers/pending`: clientes aprovados nas últimas 24 horas que ainda não têm condições comerciais. Se houver algum, ele roda na hora a sincronização de condições comerciais e de preços por região (funções do `sync-ecommerce-winthor.py`), para os preços do cliente novo aparecerem em 1 a 2 minutos após o primeiro acesso. Sem clientes pendentes, o custo é uma única chamada HTTP.

O agendamento aceita somente uma execucao ativa. Se uma leitura demorar mais que um minuto, a proxima nao concorre com ela. O checkout tambem desconta imediatamente os pedidos pendentes do proprio e-commerce; quando um pedido ainda sem NUMPED e cancelado, essa reserva local deixa de ser considerada na mesma transacao, sem aguardar a DAG.

A filial de estoque do cliente segue, nesta ordem, `PCCLIENT.CODFILIALESTOQUE`, `PCCLIENT.CODFILIALNF`, a filial do representante em `PCUSUARI` e a filial do pedido mais recente. Somente os codigos 1 e 3 sao aceitos. Se o WinThor nao permitir determinar a filial com seguranca, o pedido nao e finalizado ate a proxima sincronizacao cadastral.

O saldo detalhado das duas filiais e retornado exclusivamente para sessoes de gestao na pagina do produto. A API publica e as sessoes de clientes nao recebem nenhum campo de estoque.

### Preço por cliente

Cada cliente aprovado compra pelo preço da própria região e do plano de pagamento escolhido:

- região = `PCCLIENT.NUMREGIAOCLI` ou, se vazia, `PCPRACA.NUMREGIAO` da praça do cliente;
- bloqueio comercial = `PCCLIENT.BLOQUEIO`; somente `N` permite cotar e finalizar pedidos no e-commerce;
- planos liberados = `PCPLPAGCLI` (CODCLI × CODPLPAG); sem linhas nela, vale o `PCCLIENT.CODPLPAG`. Só entram planos ativos (`PCPLPAG.STATUS = 'A'`) que não são bonificação/troca (`TIPOPRAZO <> 'B'`), com o nome de `PCPLPAG.DESCRICAO`. O plano 54 (A VISTA DESCARREGO) é excluído para todos os clientes (`EXCLUDED_PLAN_CODES` no script);
- pedido mínimo do plano = `PCPLPAG.VLMINPEDIDO`, enviado como `minOrder`;
- coluna de preço = `PCPLPAG.NUMPR` do plano (1 a 7 → `PTABELA1` a `PTABELA7`);
- prazo do plano = `PCPLPAG.NUMDIAS`, enviado como `days`. Prazo 0 é à vista, e o pedido vai ao WinThor com cobrança DH (Dinheiro); prazo maior que 0 vai com BK (Boleto);
- o e-commerce guarda uma linha por região e produto (`region_prices`), e não por cliente, e só grava preços que mudaram;
- o catálogo e a página do produto mostram o menor preço positivo entre as tabelas dos planos liberados;
- para `IEENT = 'ISENTO'`, o backend aplica `PERACRESCISMOPF` conforme o `CODST` do produto, a `CODFILIALNF` do cliente e a UF de entrega; a regra é reaplicada no catálogo, favoritos, carrinho, orçamento e fechamento;
- quando `CODFILIALNF` não está preenchida, a filial fiscal usa, em ordem, `CODFILIALESTOQUE`, a filial do representante e a filial do pedido mais recente; sem uma filial 1 ou 3 determinável, o preço do isento permanece indisponível;
- se a combinação tributária de um cliente isento ainda não estiver sincronizada, o preço fica indisponível em vez de usar um valor sem acréscimo;
- o checkout recalcula no backend os preços e o total para o plano escolhido;
- cadastros pendentes ou ainda sem região e planos sincronizados não veem preços e não podem finalizar pedidos;
- produtos sem preço positivo na região e nas tabelas liberadas aparecem como indisponíveis para o cliente.

### Implantação e confirmação operacional

O arquivo versionado no GitHub não atualiza sozinho uma instalação externa do Airflow. Depois de alterar `airflow/dags/dag_ecommerce_produtos.py` ou `scripts/sync-ecommerce-winthor.py`, é necessário garantir que o mecanismo de implantação do Airflow copiou ou sincronizou os dois arquivos para o servidor onde scheduler e workers executam.

Para considerar a versão implantada:

1. confirme no servidor do Airflow que os arquivos possuem a mesma revisão do repositório;
2. verifique se a DAG foi carregada sem erro de importação;
3. execute uma sincronização manual após mudanças relevantes;
4. confira os logs e os registros de `product_sync_runs`;
5. confirme no e-commerce os preços, planos e o horário de atualização das condições de um cliente aprovado.
## Pedidos do e-commerce no Omega local

A DAG `ecommerce_pedidos_omega` executa a cada duas horas e espelha os cabeçalhos dos pedidos em `filial.pedidos_ecommerce`. A chave primária é `id_pedido_ecommerce`: existe uma linha por pedido, inclusive cancelamentos e bonificações. A coluna `codigo_vendedor_indicacao` identifica pedidos indicados; `dados_pedido` preserva os demais campos do cabeçalho. Itens não são transferidos.

A DAG consulta somente a rota de leitura `GET /api/integrations/reports/orders` por HTTPS. Ela não participa da criação nem da integração dos pedidos. Configure um token exclusivo de pelo menos 32 caracteres em `ECOMMERCE_ORDER_EXPORT_TOKEN` no serviço e na senha da conexão Airflow `ecommerce_orders_export`. A conexão `omega_ecommerce_report_db` aponta para o PostgreSQL local, com permissão de gravação apenas na tabela de destino. Não grave credenciais no repositório.

Crie a tabela com `sql/filial_pedidos_ecommerce.sql`, copie `dags/dag_ecommerce_pedidos_local.py` para o servidor Airflow, execute uma carga manual e confira a contagem antes de ativar o agendamento. O programa `scripts/sync_ecommerce_orders.py` usa páginas de até 500 pedidos, grava em uma transação e interrompe a carga quando a origem fica vazia ou perde mais da metade dos registros. O usuário `omega_api_readonly` recebe somente leitura para o Power BI.
