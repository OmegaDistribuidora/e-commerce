# Revisão de segurança do e-commerce Ômega — dezembro/2026

Escopo: servidor Express (`server/`), frontend React (`src/`), dependências, histórico do git e os pontos da API Omega (`C:\Repos\api`) usados pela loja.
Fora do escopo (não foi possível conferir daqui): variáveis e rede do Railway, painel do Supabase (confirmação de e-mail, política de senha, MFA), como o Railway alcança a API Omega (túnel/porta) e o Airflow.

## Resumo

| # | Falha | Gravidade | Situação |
|---|-------|-----------|----------|
| 1 | Login da gestão sem limite de tentativas | Alta | **Corrigido** (limite por IP e por e-mail). Código por e-mail em login suspeito: pendente |
| 2 | Sem cabeçalhos de segurança (CSP, HSTS, proteção contra iframe) | Alta | Pendente |
| 3 | Primeiro acesso por CPF/CNPJ revela clientes e dispara e-mails | Média | Pendente |
| 4 | Verificação de e-mail revela contas da gestão e sobrecarrega o Supabase | Média | **Corrigido** (rota desativada) |
| 5 | Troca de senha não encerra outras sessões; sessão da gestão dura 7 dias | Média | **Corrigido** |
| 6 | Mesma chave da API Omega para leitura e escrita | Média → Baixa | Analisado: chave não exposta. Separar as chaves continua recomendado |
| 7 | Produção pode subir com banco em memória e senha padrão; TLS do banco sem validação | Média | **Corrigido** (trava de produção; validação de certificado opcional) |
| 8 | Qualquer perfil da gestão altera categorias | — | Não era falha: as rotas já estavam desativadas (410). Restrição extra aplicada |
| 9 | Limite de 25 MB no corpo de todas as requisições | Baixa | **Corrigido** (2 MB; 25 MB só autenticado) |
| 10 | Cupons podem ser testados sem limite pelo cálculo do carrinho | Baixa | **Corrigido** |
| 11 | Dependências em `latest` | Baixa | Futuro (ver "Ações futuras") |
| 12 | Imagens de banner sem checagem do conteúdo real do arquivo | Baixa | **Corrigido** |

## O que foi corrigido (dezembro/2026)
- **1.** `POST /api/staff/auth/login` e `POST /api/auth/login`: no máximo 20 falhas por IP e 5 falhas por e-mail a cada 15 minutos (resposta 429). Logins certos não contam. Falhas em contas da gestão vão para o log com e-mail mascarado e IP. Os contadores ficam na memória do servidor e zeram a cada deploy.
- **4.** `POST /api/auth/check-email` responde 410; nenhuma tela usava a rota.
- **5.** Sessão do login próprio da gestão: 2 h sem uso e no máximo 12 h desde o login. Trocar a senha encerra as outras sessões do usuário. As sessões de 7 dias que existiam caem no deploy (todos precisam entrar de novo uma vez). Contas da gestão que entram pelo Supabase seguem as regras de sessão do Supabase.
- **7.** Em produção (`NODE_ENV=production` ou ambiente do Railway) o servidor não inicia sem `DATABASE_URL`, e a senha padrão do admin só existe no banco temporário de desenvolvimento. Com `DATABASE_CA_CERT` (PEM) o certificado do banco passa a ser validado; sem ela, nada muda.
- **8.** Rotas de categorias exigem admin, comercial ou marketing (já estavam desativadas).
- **9.** Corpo JSON de até 2 MB em rotas públicas e de clientes; 25 MB só para a gestão autenticada (imagens) e integrações com token. Corpo grande demais responde 413 com mensagem clara.
- **10.** `POST /api/customer/quote` e `POST /api/orders`: no máximo 15 cupons inexistentes por cliente a cada 15 minutos. Cupons válidos e carrinhos sem cupom não contam.
- **12.** Banners e imagens institucionais: o servidor identifica o tipo real pela assinatura do arquivo (PNG, JPEG, WEBP, GIF) e grava esse tipo. Arquivo que não é imagem é recusado; uma imagem com a extensão trocada (JPEG salvo como .png) continua aceita.

Teste local em PostgreSQL 17 temporário: todos os cenários acima passaram.

## Análise da chave da API Omega (item 6)
Verificado em dezembro/2026:
- A chave só é lida no servidor (`process.env.OMEGA_API_KEY` em `server/index.js` e `server/campaign-routes.js`) e vai apenas no cabeçalho das chamadas à API. O Vite só publica variáveis `VITE_*`; nenhuma rota devolve a chave ou os cabeçalhos.
- O valor das chaves (`API_KEY`, `ORDER_API_KEY`) não aparece em nenhum arquivo do e-commerce (código, `dist`, `public`, `docs`, `airflow`, `artifacts`), nem no histórico do git, nem nos logs da API.
- A API Omega compara a chave em tempo constante, não publica a documentação (`/docs` desligado), escuta só em `127.0.0.1` e é alcançada pelo túnel `cloudflared`, sem porta aberta no roteador.

Conclusão: a chave não está exposta. Hoje só alguém com acesso às variáveis do Railway ou ao `.env` da API a obtém. O risco que sobra é de defesa em profundidade: se um dia houver uma brecha no servidor do e-commerce, a mesma chave também libera as rotas de escrita. Definir um `WRITE_API_KEY` próprio custa só uma linha no `.env` e um reinício da API.

## Ações futuras
- **2.** Cabeçalhos de segurança e CSP (plano no item 2).
- **3.** Desafio anti-robô (Cloudflare Turnstile, gratuito) e limites por documento no primeiro acesso.
- **1b.** Código de verificação por e-mail em login suspeito da gestão (IP ou navegador novo, ou depois de várias falhas).
- **6.** `WRITE_API_KEY` próprio na API Omega; usuário PostgreSQL só com as tabelas que o e-commerce usa.
- **11.** Fixar versões das dependências, `npm ci` no build e Dependabot.

## Detalhes e plano de ação

### 1. Login da gestão sem limite de tentativas — Alta
**Onde:** `POST /api/staff/auth/login` e `POST /api/auth/login` (legado, desligado quando o Supabase está ativo), em `server/index.js`.
**Risco:** força bruta de senha das contas internas, inclusive o administrador. Os outros endpoints públicos têm limite; esses dois não.
**Plano:**
1. Aplicar `rateLimit` por IP (ex.: 10 tentativas / 15 min) e um contador por e-mail (ex.: 5 falhas → bloqueio de 15 min), sem revelar se o e-mail existe.
2. Registrar falhas de login (e-mail, IP, data) para auditoria.
3. Médio prazo: migrar toda a gestão para o Supabase e exigir MFA para ADMIN e COMERCIAL.

### 2. Sem cabeçalhos de segurança — Alta
**Onde:** `server/index.js` (só há `x-powered-by` desligado).
**Risco:** sem `Content-Security-Policy`, qualquer falha de XSS rouba a sessão do Supabase (que fica no `localStorage`). Sem `frame-ancestors`/`X-Frame-Options`, a gestão pode ser aberta dentro de um iframe de outro site (clickjacking: induzir um clique em "Cancelar pedido", por exemplo). Sem HSTS, o primeiro acesso pode ser rebaixado para HTTP.
**Plano:**
1. Adicionar um middleware com: `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, `Permissions-Policy` restrito.
2. CSP começando em modo `Content-Security-Policy-Report-Only` (permitindo `self`, o domínio do Supabase, `viacep`, imagens `data:`/`blob:`), conferir o console por uma semana e então ativar de fato com `frame-ancestors 'none'`.

### 3. Primeiro acesso por CPF/CNPJ — Média
**Onde:** `POST /api/customers/lookup`.
**Risco:** qualquer pessoa que digite um CNPJ descobre se ele é cliente da Ômega (informação comercial sensível para concorrentes) e dispara um e-mail de convite para o cliente real; dá para usar isso para enviar e-mails em massa em nome da Ômega. O limite atual é só por IP (10 / 15 min), contornável com vários IPs. A rota também apaga contas de autenticação confirmadas que ainda não foram vinculadas.
**Plano:**
1. Colocar um desafio anti-robô (Cloudflare Turnstile ou hCaptcha) no formulário de primeiro acesso.
2. Limitar convites por documento (ex.: 3 por dia) e por e-mail de destino, gravando no banco.
3. Responder sempre de forma parecida ("se o CNPJ estiver cadastrado, enviaremos as instruções ao e-mail registrado"), sem diferenciar "não encontrado".
4. Não apagar contas confirmadas a partir de uma rota pública; deixar isso para a gestão.

### 4. Verificação de e-mail — Média
**Onde:** `POST /api/auth/check-email`.
**Risco:** responde `accountType: 'staff'`, o que entrega a lista de e-mails internos (alvos de phishing e de força bruta). Cada chamada pode percorrer até 20 páginas da API administrativa do Supabase.
**Plano:**
1. Não diferenciar gestão de cliente na resposta pública; o login decide o destino depois da senha.
2. Guardar em cache curto o resultado da busca no Supabase, ou procurar primeiro só no banco local.
3. Reduzir o limite por IP e somar ao desafio anti-robô do item 3.

### 5. Sessões — Média
**Onde:** `server/auth.js` (7 dias) e `PUT /api/staff/password`.
**Risco:** quem roubou uma sessão continua dentro mesmo depois que a vítima troca a senha; uma sessão da gestão esquecida num computador vale por uma semana.
**Plano:**
1. Ao trocar a senha, apagar as outras linhas de `staff_sessions` do usuário.
2. Sessão da gestão: 12 h no máximo e expiração por inatividade (ex.: 2 h), renovando a cada uso.
3. Botão "sair de todos os dispositivos" e, para o admin, encerrar sessões de um usuário desativado (já acontece porque a consulta exige `active = TRUE`).

### 6. Chave da API Omega — Média
**Onde:** `C:\Repos\api` (`app/config.py`, `/v1/query`) e variável `OMEGA_API_KEY` do Railway.
**Risco:** `WRITE_API_KEY` não está definido no `.env` da API, então cai para o mesmo valor de `API_KEY`: a chave que o e-commerce usa para ler também autoriza as rotas de escrita (promotores). A rota `/v1/query` aceita SQL livre (só leitura, em transação `READ ONLY`, o que é bom), então um vazamento dessa chave expõe toda a base consultável, incluindo dados de clientes.
**Plano:**
1. Definir um `WRITE_API_KEY` próprio (32+ caracteres) e reiniciar a API.
2. Dar ao e-commerce um usuário PostgreSQL com acesso só às tabelas/visões que ele usa, ou trocar o SQL livre por rotas específicas.
3. Restringir quem alcança a API (lista de IPs de saída do Railway ou túnel com política de acesso) e trocar as chaves periodicamente.

### 7. Configuração de produção — Média
**Onde:** `server/db.js`.
**Risco:** se `DATABASE_URL` sumir por engano no Railway, o servidor sobe com banco em memória e cria o admin com a senha padrão `Admin@2026`, conhecida no código. A conexão com o banco usa `rejectUnauthorized: false` (não valida o certificado).
**Plano:**
1. Com `NODE_ENV=production`, encerrar o processo se `DATABASE_URL` ou `ADMIN_PASSWORD` faltarem.
2. Usar a rede privada do Railway ou validar o certificado do banco (CA no ambiente).

### 8. Categorias — sem risco real
**Onde:** rotas `/api/staff/categories*`.
**Correção da revisão:** as rotas já respondiam 410 para todos os perfis (categorias manuais desativadas) antes de chegar aos handlers. A restrição para admin, comercial e marketing foi aplicada mesmo assim, para o caso de as categorias voltarem.

### 9. Tamanho das requisições — Baixa
**Onde:** `app.use(express.json({ limit: '25mb' }))`.
**Risco:** qualquer rota pública aceita 25 MB de JSON; poucas requisições simultâneas consomem muita memória.
**Plano:** limite padrão de 2 MB (um carrinho com 200 itens usa menos de 30 KB) e 25 MB só para a gestão autenticada e para as integrações.

### 10. Teste de cupons — Baixa
**Onde:** `POST /api/customer/quote`.
**Risco:** um cliente logado pode testar códigos de cupom sem limite.
**Plano:** limitar por cliente (ex.: 30 cálculos com cupom / 15 min) e registrar tentativas inválidas.

### 11. Dependências em `latest` — Baixa
**Onde:** `package.json` (react, react-dom, vite, @vitejs/plugin-react, lucide-react, typescript).
**Risco:** uma versão nova comprometida ou com mudança incompatível entra sem revisão quando o lockfile é regenerado. Hoje `npm audit` não aponta falhas.
**Plano:** fixar versões (`^x.y.z`), garantir `npm ci` no build e ativar o Dependabot.

### 12. Imagens de banner — Baixa
**Onde:** `decodeBannerImage` em `server/index.js`.
**Risco:** confia no tipo declarado no `data:` sem checar a assinatura do arquivo (as fotos de produto já checam). Com `nosniff` (item 2) o risco fica mínimo.
**Plano:** conferir a assinatura de PNG, JPEG, WEBP e GIF antes de gravar.

## O que já está bem feito
- Senhas com scrypt e comparação em tempo constante; tokens de sessão aleatórios guardados só como hash.
- Cookies `HttpOnly`, `Secure` em produção e `SameSite=Lax`.
- SQL sempre parametrizado; os poucos nomes de coluna interpolados vêm de listas fixas.
- Preço, plano, crédito e cupom recalculados no servidor; pedidos e cancelamentos amarrados ao cliente da sessão.
- Token do Supabase validado por JWKS com emissor, público e algoritmo; e-mails da gestão reservados contra vínculo indevido.
- Rotas de integração com token comparado em tempo constante.
- Erros genéricos para o usuário, sem detalhes internos.
- `npm audit` sem vulnerabilidades; `.env` e `resend.txt` fora do git e nenhum segredo encontrado no histórico.
- API Omega: consultas em transação somente leitura e chave separada para pedidos.

