# E-commerce Ômega Distribuidora

Aplicação B2B responsiva com catálogo real, identificação de clientes, carrinho e pedidos integrados ao WinThor.

> **Documentação completa de funcionamento:** [docs/README.md](docs/README.md). Lá estão a arquitetura, o acesso de clientes e perfis, as regras de preço, estoque e crédito, o ciclo do pedido, a integração com o WinThor e o guia de operação. Este arquivo cobre a instalação e a configuração.

## Rodar localmente

```bash
npm install
npm run dev
```

Acesse `http://localhost:5173`. Quando `DATABASE_URL` não está definida, a API inicia um PostgreSQL temporário em memória e carrega o recorte real disponível em `server/seed-data.json`.

Para testar o login local com o cliente real Omega Matriz (`filial.dcliente`, CNPJ `41.600.131/0001-97`), use:

- E-mail: `ecommerce@omegadistribuidora.com.br`
- Senha: `Omega@2026`

Visitantes podem navegar pelo catálogo. Os preços são enviados pela API somente para clientes autenticados, aprovados e com região e planos de pagamento já sincronizados do WinThor. O pedido mínimo é o do plano de pagamento escolhido (`PCPLPAG.VLMINPEDIDO`), validado também no servidor; o carrinho mostra o menor mínimo entre os planos do cliente.

Clientes autenticados podem favoritar produtos no catálogo. Os favoritos são persistidos no PostgreSQL por cliente e aparecem na aba **Favoritos** da área da conta; produtos inativos ou restritos para o cadastro não são retornados pela API.

## PostgreSQL local persistente

Com o Docker Desktop iniciado:

```bash
docker compose up -d
```

Copie `.env.example` para `.env` ou defina a variável antes de iniciar:

```powershell
$env:DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/omega_ecommerce'
npm run dev
```

As tabelas e o seed inicial são criados automaticamente.

## Atualizar o catálogo de referência local

O comando abaixo atualiza apenas os dados de referência usados no desenvolvimento local. Ele não é a fonte operacional do ambiente de produção:

```bash
npm run seed:refresh
```

Em produção, produtos, hierarquia comercial, preços por região, planos de pagamento, limite de crédito e compromissos financeiros são sincronizados do WinThor pela DAG descrita em `airflow/README.md`. Nenhuma credencial deve ser gravada no repositório.

## Railway

1. Crie um serviço PostgreSQL no projeto do Railway.
2. No serviço da aplicação, crie `DATABASE_URL` como referência a `${{Postgres.DATABASE_URL}}` (ajuste `Postgres` se o serviço tiver outro nome). Nunca use `localhost` nessa variável no Railway.
3. Não configure `VITE_PORT`; o Railway injeta `PORT` automaticamente e o servidor já utiliza essa porta.
4. Configure `SOURCE_DATABASE_URL` somente quando houver um banco-fonte com `filial.dcliente`. Essa variável não deve apontar para o PostgreSQL vazio da aplicação.
5. A infraestrutura do serviço está declarada em `.railway/railway.ts`. O Railpack detecta os scripts do `package.json`, executa `npm run build` e inicia a aplicação com `npm run start`.

O arquivo de infraestrutura mantém as variáveis como **não gerenciadas pelo código**: segredos e configurações continuam no painel do Railway e nunca são copiados para o repositório. Para conferir uma mudança de infraestrutura antes de aplicá-la, use `railway config plan`; para aplicá-la, use `railway config apply`.

O servidor Express aplica o schema, carrega o seed somente se a tabela de produtos estiver vazia e serve o frontend compilado. Clientes usam Supabase Auth, com JWT validado no backend e vínculo pelo campo `supabase_user_id`. Usuários internos continuam usando senha derivada com `scrypt` e sessão em cookie HTTP-only. Senhas e chaves privadas do Supabase não são armazenadas no frontend.

### Autenticação de clientes

O Supabase é usado exclusivamente para autenticação; catálogo, clientes, pedidos e demais dados comerciais continuam no PostgreSQL do Railway. Configure no backend `SUPABASE_URL`, `SUPABASE_JWT_AUDIENCE` e `SUPABASE_SERVICE_ROLE_KEY`. No frontend, exponha somente `VITE_SUPABASE_URL` e `VITE_SUPABASE_PUBLISHABLE_KEY`.

Para ativar o Google Analytics 4, configure `VITE_GA_MEASUREMENT_ID` com o ID do fluxo Web (`G-...`) no ambiente de build do Railway e publique novamente. Sem um ID válido, a tag e o aviso de consentimento ficam desativados. Com o ID, a tag só é carregada após o visitante aceitar cookies de análise; a preferência pode ser alterada no rodapé. Os eventos de e-commerce usam código de produto e ID interno do pedido, sem dados cadastrais do cliente.

Cadastro, confirmação por OTP e recuperação de senha usam o SMTP configurado no Supabase. A credencial SMTP/Resend e a `SUPABASE_SERVICE_ROLE_KEY` nunca devem usar o prefixo `VITE_` nem ser enviadas ao navegador.

O primeiro acesso começa pela escolha entre Pessoa Física e Pessoa Jurídica e pela consulta do CPF/CNPJ na API protegida. Quando o documento já existe no cadastro comercial, o sistema usa exclusivamente o e-mail oficial para enviar o link de criação da senha. Quando não existe, o cliente preenche uma proposta cadastral, confirma o e-mail por OTP e fica em análise. A equipe informa o CODCLI na aprovação; o backend confere se o código e o documento correspondem e então substitui os dados provisórios pelos dados oficiais. Cadastros aprovados têm seus dados e condições comerciais atualizados pela sincronização periódica.

O remetente de produção é `Ômega Distribuidora <contato@omegadistribuidora.com.br>`. Ele é configurado no SMTP do Supabase, usando o Resend apenas no backend; nenhuma credencial SMTP é exposta ao navegador.

### Conta administrativa

Defina no serviço do e-commerce:

- `ADMIN_EMAIL` (opcional; padrão `admin@omegadistribuidora.com.br`)
- `ADMIN_NAME` (opcional)
- `ADMIN_PASSWORD` (obrigatória para criar o primeiro administrador)
- `ADMIN_PASSWORD_RESET=true` (opcional; redefine a senha da conta `ADMIN_EMAIL` para `ADMIN_PASSWORD` na inicialização e encerra as sessões dela. Remova a variável depois do primeiro acesso)

A conta inicial é criada apenas quando ainda não existe. Depois, o Administrador cria usuários Administradores, Comerciais, de Marketing, de Televendas ou de Cobrança em `/gestao`. Somente Administradores criam usuários internos.

### Sincronização WinThor

A DAG versionada em `airflow/dags/dag_ecommerce_produtos.py` executa a cada minuto e sincroniza produtos com `PCPRODUT.ENVIAECOMMERCE = 'S'`, hierarquia Departamento → Seção, preços por região e plano, condições comerciais, acréscimos tributários para clientes isentos, bloqueio de compra do `PCCLIENT`, compromissos de crédito e restrições de fornecedor da `PCRESTRICAOVENDA` por praça/cliente. As execuções rápidas enviam somente produtos, preços e condições alterados; a cada seis minutos ocorre uma reconciliação completa que também remove os registros ausentes. Os dados são enviados à API HTTPS protegida por `PRODUCT_SYNC_TOKEN`; o PostgreSQL permanece privado no Railway. Consulte `airflow/README.md` para implantação, Connections e validação operacional.

As campanhas de desconto são criadas na área de gestão pelos perfis Administrador, Comercial e Marketing. Podem incluir produtos, seções ou fornecedores, desconto percentual, valor fixo ou “compre X, leve Y”, mínimos em unidades somadas ou caixas completas e público por cliente/cidade. O backend valida novamente período, público, itens e valores ao cotar e fechar o pedido. As campanhas antigas sincronizadas permanecem guardadas, mas não aparecem nem aplicam descontos. O sincronizador de produtos atualiza os vínculos das campanhas quando o catálogo muda.

### Organização do catálogo

O catálogo utiliza exclusivamente a hierarquia `Departamento → Seção → Produtos` sincronizada do WinThor. Não existe manutenção manual de categorias na área de gestão.

Os perfis internos são:

- `ADMIN`: acesso completo, clientes, pedidos, cupons, carrinhos abandonados, conteúdo da loja e criação de usuários;
- `COMERCIAL`: pedidos (consulta, cancelamento e NUMPED manual), cupons, aprovação de clientes, campanhas e conteúdo da loja;
- `MARKETING`: campanhas, banners, destaques, página institucional, fotos de produtos e logos de fornecedores;
- `TELEVENDAS`: carrinhos abandonados dos clientes da própria carteira;
- `COBRANCA`: consulta e aprovação de clientes.

Detalhes em [docs/clientes-e-acesso.md](docs/clientes-e-acesso.md).

### Fotos de produtos e fornecedores

Em **Gestão → Fotos**, as abas **Produtos** e **Fornecedores** permitem adicionar, substituir e excluir imagens individualmente ou importar um lote de até 500 arquivos. O código no nome identifica o cadastro: `16449.webp`, `16449_A.png` ou `nome-16449.webp`; para fornecedores, use o código do fornecedor.

O lote mostra uma prévia por arquivo, bloqueia códigos duplicados e desconhecidos e permite escolher entre preencher somente imagens ausentes (padrão) ou substituir existentes. Os envios são sequenciais, com progresso e resultado individual; falhas podem ser tentadas novamente pelo botão de continuar. Ao parar ou sair do módulo, os envios seguintes são interrompidos e os já concluídos permanecem salvos. O lote não é persistido ao recarregar a página.

São aceitos PNG, JPEG e WEBP de até 20 MB na entrada, convertidos no navegador para WEBP de até 1600 px no maior lado e 5 MB na saída, mantendo proporção e transparência. As fotos dos produtos continuam na tabela `products`; logos enviadas ficam na nova tabela `supplier_logos`, criada automaticamente na inicialização. As logos estáticas existentes são preservadas até serem substituídas ou excluídas pela gestão. A exclusão registra uma substituição vazia, evitando que a logo antiga reapareça. Não é necessário alterar a DAG para importar imagens.

Validação local isolada (sem carregar `.env`, sem usar o banco de produção): `npm run build` e `node scripts/test-photos.mjs`. O teste usa o PostgreSQL em memória e Chrome instalado para verificar API, permissões e importação pela interface.

### Preços, planos e crédito

- A região de preço vem de `PCCLIENT.NUMREGIAOCLI`; quando não informada, usa `PCPRACA.NUMREGIAO`.
- Os planos liberados vêm de `PCPLPAGCLI`; se não houver registros para o cliente, usa-se `PCCLIENT.CODPLPAG`.
- Entram somente planos ativos em `PCPLPAG` e que não sejam de bonificação/troca (`TIPOPRAZO <> 'B'`). O plano 54 (A VISTA DESCARREGO) nunca entra, para nenhum cliente.
- Cada plano tem o seu pedido mínimo (`PCPLPAG.VLMINPEDIDO`).
- `PCPLPAG.NUMPR` seleciona a coluna `PCTABPR.PTABELA1` a `PTABELA7`.
- Catálogo e página do produto mostram o menor preço positivo entre os planos liberados. O checkout recalcula o pedido no backend para o plano escolhido.
- Para clientes com `PCCLIENT.IEENT = 'ISENTO'`, o backend acrescenta ao preço o `PERACRESCISMOPF` ligado ao `CODST` do produto, considerando a filial fiscal do cliente e a UF de entrega.
- Cliente ainda não aprovado ou sem condições comerciais sincronizadas não recebe preço e não pode finalizar pedidos.
- Cliente com `PCCLIENT.BLOQUEIO` diferente de `N` não pode cotar nem finalizar pedidos; a API revalida o bloqueio independentemente da interface.
- Crédito disponível = `LIMCRED` − títulos em aberto − pedidos não faturados no WinThor − pedidos do e-commerce ainda não considerados pela última leitura do WinThor.
- O checkout impede pedidos acima do crédito disponível.

### Pedidos e integração com o WinThor

Ao finalizar o pedido, o e-commerce o envia sozinho ao WinThor, em segundo plano, pela API Ômega (`/v1/winthor/pedidos/enviar`), que grava pela API oficial do WinThor (WTA). O cliente escolhe só o plano de pagamento: à vista entra com cobrança DH (Dinheiro) e a prazo com BK (Boleto). Itens grátis seguem num pedido de bonificação separado (tipo de venda 5, plano 8, cobrança BNF). Se o envio falhar, Administradores e Comerciais digitam o pedido no WinThor e informam o `NUMPED` na gestão.

O cliente vê **Em análise**, **Liberado**, **Enviado**, **Entregue** ou **Cancelado** numa barra de progresso, com a previsão de entrega (DTENTREGA + 2 dias úteis) quando o pedido tem NUMPED. O painel interno também mostra a posição real do WinThor. O status é atualizado a cada 3 minutos; pedidos cancelados não são mais consultados.

O cliente, Administradores e Comerciais podem cancelar pedidos sem NUMPED em análise ou com NUMPED nas posições Bloqueado (B) ou Liberado (L). O cancelamento é feito também no WinThor. Montado, faturado ou entregue não cancela pela loja.

Configure no Railway:

- `OMEGA_API_URL=https://apiomega.williamfmarinho.com.br`
- `OMEGA_API_KEY` com a chave de leitura da API Ômega
- `OMEGA_ORDER_API_KEY` com a chave exclusiva de pedidos (igual a `ORDER_API_KEY` no `.env` da API Ômega)
- `ORDER_STATUS_CACHE_MINUTES=3`
- `OMEGA_ORDER_SELLER_CODE=3068` (opcional): vendedor padrão, que não vale como código de indicação

Regras completas em [docs/pedidos.md](docs/pedidos.md) e [docs/integracao-winthor.md](docs/integracao-winthor.md).

## Estrutura principal

- `docs/`: documentação de funcionamento
- `src/`: interface React/TypeScript
- `server/index.js`: API HTTP
- `server/schema.sql`: schema PostgreSQL
- `server/seed-data.json`: recorte de referência para inicialização local
- `scripts/export-reference-data.py`: exportação segura do DW
- `.railway/railway.ts`: infraestrutura do serviço no Railway

O ranking “Mais vendidos” é calculado pela tabela `sales`, usando somente os últimos sete dias. A sincronização rápida de produtos, preços e condições comerciais é agendada a cada minuto; a conferência completa ocorre a cada seis minutos.
