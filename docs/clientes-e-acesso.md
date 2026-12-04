# Clientes, acesso e perfis

## Login

Clientes e equipe usam a mesma tela de login da loja. A tela tenta primeiro o login do Supabase e, se ele recusar, o login próprio da gestão. A antiga consulta `POST /api/auth/check-email` foi desativada (responde 410) porque revelava quais e-mails são da gestão.

O login com senha da gestão (`POST /api/staff/auth/login`) aceita no máximo 20 falhas por IP e 5 falhas por e-mail a cada 15 minutos; depois disso responde 429. Falhas em contas da gestão ficam registradas no log do servidor com o e-mail mascarado e o IP.

- **Clientes** entram pelo Supabase Auth. O navegador recebe o token do Supabase, e o backend valida o JWT em toda requisição e encontra o cliente por `customers.supabase_user_id`.
- **Equipe interna** pode entrar pelo Supabase (quando o usuário interno tem `supabase_user_id`) ou pelo login próprio da gestão (`POST /api/staff/auth/login`), com senha `scrypt` e sessão em cookie HTTP-only `omega_staff`. Essa sessão vale até 2 horas sem uso e no máximo 12 horas desde o login; trocar a senha encerra as outras sessões do usuário.
- Um mesmo e-mail nunca pode ser de cliente e de usuário interno ao mesmo tempo. O backend recusa nos dois sentidos.
- Usuários internos podem ver o catálogo e as ofertas, mas não podem montar carrinho nem fazer pedido.

## Primeiro acesso de cliente já cadastrado no WinThor

1. O cliente escolhe Pessoa Física ou Jurídica e informa o CPF ou CNPJ (`POST /api/customers/lookup`, limitado a 10 tentativas a cada 15 minutos por IP).
2. O backend consulta o cadastro oficial pela API Ômega (`/v1/winthor/clientes/por-documento`).
3. Se o cliente existe e tem e-mail no WinThor, o Supabase envia um convite para **esse e-mail oficial**, e a tela mostra o e-mail mascarado (por exemplo `jo****ste@g**.com`). O cliente não escolhe o e-mail: o login é sempre o e-mail do cadastro comercial.
4. O cliente abre o link, define a senha e é levado de volta à loja. Só nesse momento o cadastro é criado no e-commerce (`POST /api/auth/link`), já aprovado, com o CODCLI e os dados oficiais.
5. Os preços aparecem quando as condições comerciais do cliente são sincronizadas. O job de estoque (a cada minuto) procura clientes aprovados nas últimas 24 horas que ainda não têm condições e dispara a sincronização deles na hora. Na prática, os preços aparecem em 1 a 2 minutos. Enquanto isso, a loja mostra "Carregando seus preços" e confere de novo sozinha.

Situações que bloqueiam o primeiro acesso:

| Situação | O que o cliente vê |
|---|---|
| Cliente sem e-mail válido no WinThor | Pedido para falar com a equipe (o cadastro precisa ser corrigido no WinThor) |
| E-mail oficial já usado por outro cliente do e-commerce | Mensagem com o e-mail mascarado pedindo para falar com a equipe |
| E-mail oficial pertence a um usuário interno | Mensagem pedindo para falar com a equipe |
| CPF/CNPJ já ligado a outra conta de acesso | Mensagem pedindo para falar com a equipe |

Se o e-mail do WinThor estava errado e foi corrigido, um novo pedido de acesso apaga os convites ainda não concluídos que foram para e-mails antigos do mesmo documento.

## Cadastro novo (cliente que não existe no WinThor)

1. O documento não é encontrado no WinThor. O cliente preenche uma proposta cadastral: razão social, fantasia, telefone, e-mail e endereço.
2. O CEP é consultado no ViaCEP. Só o Ceará é atendido. Fora do CE aparece "No momento estamos atendendo exclusivamente o estado do Ceará".
3. O cliente confirma o e-mail por código (OTP do Supabase) e define a senha.
4. O cadastro fica **em análise** (`registration_status = 'pending'`). O cliente pode entrar e navegar, mas não vê preços nem faz pedidos. Enquanto está em análise, ele pode alterar os próprios dados. Depois de aprovado, só a equipe altera, pelo WinThor.
5. A equipe cadastra o cliente no WinThor e, na gestão (aba **Clientes**), informa o CODCLI na aprovação (`POST /api/staff/customers/:id/approve`). O backend confere se o CODCLI existe, se o CPF/CNPJ é o mesmo do cadastro e se o cliente tem e-mail. Então troca os dados provisórios pelos oficiais e muda o e-mail de login para o e-mail oficial, se for diferente.
6. A partir daí o cliente segue o mesmo caminho do item 5 acima: os preços aparecem na próxima sincronização.

Também é possível revincular um cliente aprovado a outro CODCLI. Nesse caso, as condições comerciais antigas são apagadas e recarregadas na próxima sincronização.

## Dados do cliente

- Os dados de clientes aprovados (nome, endereço, telefone, e-mail, canal) são atualizados pela sincronização a partir do WinThor. Se o e-mail oficial mudar no WinThor, o login no Supabase muda junto, desde que o novo e-mail não seja de outra conta.
- O cliente vê na área da conta o limite de crédito, os títulos em aberto, os pedidos em aberto, o crédito disponível e os planos liberados (`GET /api/customer/commercial-conditions`).
- **Exclusão de cliente** (só ADMIN): sem pedidos, o registro é apagado. Com pedidos, o cliente é desativado, e o e-mail e o documento são liberados (trocados por valores de "removido") para preservar o histórico. Nos dois casos o acesso no Supabase é removido.

## Perfis da área de gestão (`/gestao`)

| Perfil | O que acessa |
|---|---|
| `ADMIN` | Tudo: pedidos, cupons, clientes, carrinhos abandonados, campanhas, fotos, destaques, banners, página institucional, usuários internos e exclusão de clientes |
| `COMERCIAL` | Pedidos (consultar, cancelar, informar NUMPED manual), cupons, clientes (aprovar e vincular CODCLI), campanhas, fotos, destaques, banners, página institucional, configurações da própria conta |
| `MARKETING` | Campanhas, fotos de produtos e logos de fornecedores, destaques, banners, página institucional, configurações da própria conta |
| `TELEVENDAS` | Só **Carrinhos abandonados** da própria carteira, mais configurações da própria conta |
| `COBRANCA` | Só **Clientes** (consultar e aprovar cadastros) |

Somente o ADMIN cria usuários internos. A conta administrativa inicial é criada na inicialização a partir de `ADMIN_EMAIL`, `ADMIN_NAME` e `ADMIN_PASSWORD`. `ADMIN_PASSWORD_RESET=true` redefine a senha dela e encerra as sessões; remova a variável depois de usar.

### Televendas e carrinhos abandonados

- Um usuário TELEVENDAS tem um **código principal**. A carteira é montada pela API Ômega: os códigos de RCA ligados ao principal em `filial.tauxagregacodigo` e os clientes de `filial.dcliente` que têm um desses RCAs como `codusur1` ou `codusur2`. A carteira fica em cache por 24 horas.
- A aba mostra carrinhos parados há pelo menos 1 dia, com itens ativos, até 100 carrinhos, com o preço que o cliente veria (menor preço entre os planos liberados, com acréscimo de isento).
- O ADMIN vê todos os carrinhos.
