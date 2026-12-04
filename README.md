# Kova API

API Node.js para o site Kova, com MongoDB. Este projeto é independente do site e deve ser hospedado separadamente; o GitHub Pages não executa a API.

## Configuração

1. Instale Node.js 20 ou superior e execute `npm install` nesta pasta.
2. Crie um banco MongoDB vazio no Atlas ou em um replica set, necessário para as transações de departamentos e notas fiscais, e configure a rede e um usuário de banco com as permissões necessárias. Não compartilhe nem publique a URI.
3. Copie `.env.example` para `.env` e preencha `MONGODB_URI`, `MONGODB_DB` e `ALLOWED_ORIGINS`. Informe origens completas do site, separadas por vírgula e sem caminhos ou barra final, por exemplo `https://usuario.github.io`. Para desenvolvimento, sirva o site por HTTP e inclua sua origem, por exemplo `http://localhost:5500`.
4. Execute `npm start` nesta pasta. A API abre a porta imediatamente e responde HTTP 503 enquanto conecta ao banco e cria os índices necessários. Se a conexão ou a criação dos índices falhar, registra o erro e encerra o processo.
5. Em produção, configure as mesmas variáveis no provedor de hospedagem da API. Use HTTPS e configure `TRUST_PROXY` com a quantidade exata de proxies confiáveis entre o cliente e a API; deixe `0` se a API receber conexões diretamente.
6. No projeto do site, configure `window.API_BASE_URL` em `config/config.js` com a URL HTTPS pública da API, sem barra final. Não inclua credenciais nesse arquivo.

`GET /api/health` retorna HTTP 503 durante a inicialização e `{"ready":true}` quando a API está pronta. O site aguarda essa verificação antes de enviar o login. Publique a API atualizada antes do site.

O arquivo `.env` e o diretório `node_modules` não devem ser publicados. A limitação de tentativas de login é por IP e por processo; em hospedagens com múltiplas instâncias, configure limitação compartilhada no proxy ou provedor.

### Recuperação de senha por e-mail

Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` (endereço de remetente simples) e `PUBLIC_SITE_URL` no ambiente da API. A URL é a raiz pública do site, inclusive o caminho do projeto no GitHub Pages; use HTTPS, exceto em localhost para desenvolvimento. A porta 465 usa TLS direto; as demais exigem STARTTLS. Sem a configuração completa, solicitações de recuperação retornam erro 503. Não publique as credenciais SMTP.

O cadastro exige e-mail exclusivo por conta, normalizado para minúsculas; o e-mail de contato do fornecedor é independente. Compradores e administradores podem consultar contas por `GET /api/users` e salvar e-mail, perfil e departamentos em uma única operação transacional com `PATCH /api/users/:username`. Os endpoints separados `PATCH /api/users/:username/email` e `PATCH /api/users/:username/role` continuam disponíveis. Somente administradores podem alterar os dados de outras contas administradoras. Confirme a identidade por outro canal antes de fazer alterações. Contas antigas sem e-mail validado continuam funcionando, mas precisam receber um e-mail por esse procedimento para habilitar a recuperação. E-mails antigos sem chave validada não são automaticamente migrados.

`POST /api/password-reset/request` recebe `email` e retorna mensagem genérica para contas inexistentes ou inativas. O link expira em 30 minutos; somente o hash do token fica no banco e há intervalo mínimo de 60 segundos entre envios para a mesma conta. `POST /api/password-reset/confirm` recebe `token` e `password`; a troca, o consumo do token e a revogação das sessões usam uma transação MongoDB. Alterar o e-mail invalida o token. As rotas têm limite de tentativas por IP e por processo; em múltiplas instâncias, aplique também limitação compartilhada.

## Contas

Um administrador com acesso seguro ao ambiente da API cria as contas de comprador usando um terminal interativo nesta pasta, conectado ao mesmo banco. O comando também pode criar diretamente contas de solicitador e fornecedor:

```powershell
npm run create-user -- usuario solicitador ID-DEPARTAMENTO[,OUTRO-ID]
npm run create-user -- usuario comprador
npm run create-user -- usuario administrador
npm run create-user -- usuario fornecedor CODIGODE16DIGITOS
```

Para fornecedores, substitua `CODIGODE16DIGITOS` pelo código hexadecimal real. Informe um e-mail exclusivo e confirme a senha quando solicitado, sem colocar a senha no comando, no repositório ou em mensagens. Ela deve ter entre 12 e 128 caracteres.

Para solicitadores, informe um ou mais IDs de departamentos existentes, separados por vírgula e sem espaços. Um comprador deve primeiro cadastrá-los no site; os IDs e nomes também podem ser consultados em `GET /api/departments`. O perfil administrador tem as mesmas permissões de comprador e é criado pelo comando administrativo, não pelo cadastro público.

Novos solicitadores e fornecedores também podem solicitar cadastro pelo site. As contas ficam pendentes e não podem iniciar sessões ou usar sessões existentes até que um comprador as aprove na página **Cadastros**. O comprador pode recusar a solicitação; contas recusadas não permitem acesso e permanecem registradas, com o nome de usuário reservado. O administrador deve tratar pedidos de revisão diretamente no banco.

Antes de aprovar um representante, o comprador deve verificar a identidade e o vínculo com o fornecedor por um canal confiável: qualquer pessoa que conheça o CPF ou CNPJ pode informá-lo. O fornecedor deve estar previamente cadastrado com o mesmo documento; vários representantes podem ser aprovados. Contas de fornecedor antigas ou criadas pelo comando administrativo só entram após o cadastro de um fornecedor com o código correspondente. Se o código antigo não corresponder a um fornecedor cadastrado, é necessário solicitar nova conta com o documento correto. Compradores não podem ser criados pelo cadastro público.

O cadastro de representante aceita `supplierContact` com endereço, telefone, e-mail e os campos opcionais CEP, número e complemento. Os dados ficam visíveis aos compradores e substituem os correspondentes no fornecedor somente em uma aprovação transacional; recusas e solicitações antigas sem esses dados não alteram o fornecedor. A observação cadastrada pelo comprador é preservada.

Compradores gerenciam os departamentos no site. Novos solicitadores precisam selecionar pelo menos um departamento, e compradores podem revisar essa seleção ao aprovar. Departamentos vinculados a qualquer conta, inclusive pendente ou recusada, não podem ser excluídos. Contas antigas continuam acessíveis sem migração; cadastros pendentes antigos precisam receber departamentos na aprovação. O cadastro de solicitadores, a revisão e a exclusão de departamentos usam transações MongoDB para evitar vínculos inconsistentes.

Compradores e administradores cadastram fornecedores em `/api/suppliers`, com nome, CPF ou CNPJ, endereço, telefone e e-mail, além dos campos opcionais `cep`, `number` e `observation`. O campo `cnpj` aceita CPF de 11 dígitos ou CNPJ de 14 caracteres, mantém o valor normalizado e é imutável; ele determina o código de fornecedor. O CEP informado deve ter oito dígitos. Fornecedores antigos continuam válidos sem os campos opcionais, e uma edição que os omita preserva seus valores. Também cadastram unidades, produtos e licitações. Cada item da licitação tem identidade própria, lote e número positivos e quantidade total; itens com vencedor têm fornecedor, marca, preço unitário e limites por departamento. Um lote não pode misturar modalidades ou ter vencedores diferentes quando a modalidade for por lote. Os limites já consumidos não podem ser reduzidos ou removidos.

Pedidos de licitação exigem `tenderId`, `departmentId` e `tenderItemId` em cada item. Solicitadores devem pertencer ao departamento selecionado. A API exige o fornecedor vencedor e o preço unitário da licitação para todos os itens do pedido. Os saldos são separados por item da licitação, mesmo que o produto se repita. Licitações antigas precisam ser completadas com lote, item, vencedor e preço antes de seus itens serem usados; seus vínculos e consumos são preservados na edição. Pedidos antigos sem licitação continuam editáveis e não consomem saldos. As rotas `/api/units`, `/api/catalog-items`, `/api/tenders` e `/api/tenders/:id/availability?departmentId=...` disponibilizam os dados; solicitadores também podem cadastrar produtos em `/api/catalog-items`.

`DELETE /api/tenders/:id` permite a compradores e administradores excluir uma licitação sem pedidos vinculados. A verificação é transacional e não remove produtos ou fornecedores.

Compradores podem enviar `POST /api/imports/preview` em multipart com `type` e `file`: cada tipo usa seu modelo `.xlsx` disponibilizado pelo site; fornecedores e itens também aceitam PDF de homologação no formato reconhecido. O limite é 5 MB e 200 linhas de registros. Em pregões, a coluna `Marca` é opcional na planilha e planilhas antigas são aceitas. As unidades importadas são normalizadas para singular e inicial maiúscula e comparadas com nomes e siglas existentes para reutilizar o cadastro sem duplicá-lo. A confirmação e a criação ou edição de licitações exigem `expiresOn` em `AAAA-MM-DD` e `brand` não vazio, com até 120 caracteres, para cada item com vencedor. A marca pertence ao item da licitação, não ao produto do catálogo. Itens sem fornecedor são desertos: marca, preço e limites são opcionais, e eles não ficam disponíveis para pedidos. Itens já utilizados não podem ser alterados para desertos. Na planilha, deixe fornecedor e CPF/CNPJ vazios para indicar um item deserto. Licitações antigas continuam consultáveis e precisam receber data e marcas ao serem editadas. Na planilha de fornecedores, dados de contato são opcionais, mas, quando fornecidos, endereço, telefone e e-mail são obrigatórios. `POST /api/imports` confirma os dados revisados em transação. Fornecedores e produtos existentes são reutilizados sem sobrescrever dados; fornecedores sem contatos ficam incompletos. Pregões importados permanecem indisponíveis para pedidos até todos os itens com vencedor receberem limites por departamento. A importação exige MongoDB replica set.

As células de texto podem conter formatação parcial; fórmulas continuam sendo recusadas. Identificação e número do pregão são lidos de B1 e B2 e enviados na confirmação.

Itens aceitam nome abreviado de até 100 caracteres e descrição completa de até 2000. Na importação de pregões, itens novos recebem como nome abreviado o início da descrição completa, limitado a 100 caracteres sem cortar palavras; cadastros existentes não são alterados. A disponibilidade da licitação inclui `fullDescription` do item cadastrado para consulta na criação do pedido.

`GET /api/tenders/summary` lista os pregões e datas para solicitadores e compradores e indica em `canCreateOrders` se o pregão está vigente, completo e tem itens com vencedor e limite para os departamentos da conta. A disponibilidade de saldo é conferida separadamente. Novos pedidos são recusados a partir da data de expiração, inclusive, ou quando a data não está cadastrada. Pedidos existentes continuam editáveis. A data atual usa o fuso `America/Sao_Paulo`.

`GET /api/tenders/:id/items` permite a solicitadores, compradores e administradores consultar todos os itens de um pregão, inclusive desertos e itens de outros departamentos, com fornecedor, quantidade licitada, preço unitário e descrição completa do catálogo (`fullDescription`). A resposta não inclui códigos de fornecedor nem limites por departamento. A seleção de itens para pedidos continua limitada aos departamentos autorizados.

Dispensas usam `POST /api/exemptions` em multipart, com o campo JSON `order` e os PDFs `termo`, `reserva` e `demanda` obrigatórios (até 5 MB cada). A criação e os documentos são persistidos em transação. As rotas `/api/exemptions/:id/documents` e `/api/exemptions/:id/documents/:type` exigem comprador ou solicitador do departamento. Um comprador decide em `PATCH /api/exemptions/:id/decision` (`versao` e `decision`: `aprovado` ou `indeferido`); não é possível reabrir uma dispensa indeferida.

Após aprovação, `POST /api/exemptions/:id/formalizations` recebe `versao`, `supplierId`, `tipo_documento`, `AF` e itens com `codigo` e preço final `preco`. Cada chamada formaliza os itens selecionados em uma AF/OS por fornecedor; os restantes podem ser formalizados depois. A operação transacional impede formalização duplicada e usa a numeração e unicidade existentes de AF/OS. Cada AF/OS gerada tem código público aleatório exclusivo de 32 caracteres e não é retornada pela consulta com o código determinístico do fornecedor. O acesso autenticado do representante continua vinculado ao fornecedor. Itens e fornecedor da AF/OS não podem ser alterados pela edição geral.

O cadastro público também é limitado por IP e por processo. Em hospedagens com múltiplas instâncias, configure limitação compartilhada no proxy ou provedor.

Solicitadores criam pedidos; compradores criam e editam pedidos e alteram seu status. Novos pedidos são pendentes até um comprador liberá-los como `em aberto`. Pedidos não liberados são acessíveis apenas a compradores e a solicitadores vinculados ao departamento do pedido; registros antigos não liberados sem departamento ficam restritos aos compradores. Fornecedores só acessam pedidos liberados vinculados ao código de sua conta, podendo alterar prazos e anexar notas fiscais; pedidos concluídos permanecem acessíveis. Todos os três perfis podem enviar mensagens nos pedidos acessíveis. Sem login, a consulta exige o código do fornecedor e não retorna pedidos pendentes, mensagens ou notas. Os status de pedidos antigos são preservados.

`DELETE /api/orders/:id` recebe `versao` em JSON e permite a compradores e administradores excluir permanentemente pedidos comuns pendentes sem entregas, notas fiscais ou histórico de cancelamento. Dispensas e suas AF/OS não são aceitas. A exclusão remove os comentários e registros de leitura das notificações e libera o saldo reservado da licitação em transação; uma versão desatualizada é recusada.

`GET /api/orders` inclui `deliveryLocation` com nome e endereço do local vinculado a cada pedido autorizado, ou `null` quando não houver local. O site usa o endereço para carregar um mapa do OpenStreetMap nos detalhes do pedido.

Fornecedores também podem atualizar quantidades entregues em pedidos `em aberto` via `PATCH /api/orders/:id/delivery`, informando `versao` e itens com `codigo` e `quantidade_entregue`. A API valida o vínculo, os limites e a versão, recalcula os valores e registra nos comentários o item e lote da licitação e as quantidades anterior e nova; quando o lote de um pedido antigo não pode ser encontrado, o evento informa essa ausência. Pedidos concluídos precisam ser reabertos pelo comprador. Alterações de prazo e inclusão de notas também geram eventos de fornecedor.

Fornecedores solicitam cancelamento parcial ou total das unidades não entregues via `POST /api/orders/:id/cancellations`; cada item pode ter uma solicitação pendente. Um comprador aprova ou recusa via `PATCH /api/orders/:id/cancellations/:cancellationId`, informando na aprovação `releaseBalance` para escolher se a quantidade volta ao saldo da licitação. A aprovação verifica novamente a quantidade, recalcula os valores e, quando há devolução, serializa o saldo com as outras operações da licitação. Solicitações e decisões usam a versão do pedido e ficam nos comentários. O fornecedor pode anexar posteriormente um ofício PDF de até 5 MB; compradores e demais usuários autorizados ao pedido podem consultá-lo. Enquanto houver solicitação pendente ou aprovada, a edição geral preserva os itens, quantidades e fornecedor.

Na criação, `tipo_documento` deve ser `AF` ou `OS`; o campo `AF` contém o número, somente dígitos, e pode ficar vazio. O comprador confirma ou altera tipo e número no PATCH de status. Um pedido pendente deve passar por `em aberto` antes de ser concluído. A liberação define `identificado: true`, preservado na reabertura; o ID interno `PED-...` não muda. Registros antigos sem tipo ou com número não numérico exigem correção, sem presumir AF ou OS. Um pedido identificado não pode ser editado sem tipo e número.

O código do documento combina tipo, número e o ano de `data`, como `AF8235.2026`; zeros à esquerda são removidos do código. Um índice único impede repetir o mesmo tipo, número e ano, inclusive entre pedidos pendentes cujo número já foi informado. Depois da liberação, códigos antigos permanecem reservados e válidos se o documento for corrigido. Pedidos antigos sem tipo não podem ser identificados automaticamente e não reservam código até serem atualizados.

Novas mensagens registram o usuário, seu nome e perfil no momento do envio. Mensagens antigas sem esses dados continuam disponíveis sem atribuição presumida. Alterações de prazo, conclusão/reabertura e inclusão de nota geram mensagens do sistema; não há eventos retroativos. O anexo exige o campo `numero` (1 a 50 caracteres) além do arquivo. O anexo e sua mensagem são gravados na mesma transação e incrementam a versão do pedido.

`GET /api/notifications` retorna a contagem de eventos não lidos e até 100 eventos, priorizando os não lidos. `POST /api/orders/:id/notifications/:eventId/read` registra a leitura por usuário; `GET` e `PUT /api/orders/:id/follow` consultam ou alteram o acompanhamento. A autorização do pedido é verificada em todas as operações. Novos criadores e usuários que interagem acompanham o pedido; representantes acompanham automaticamente os pedidos liberados de seu fornecedor. Cada ação que gera evento inclui autor e identidade única no registro de comentários; eventos antigos não são convertidos em notificações. A notificação não inclui os próprios eventos nem eventos anteriores ao início do acompanhamento. Ao deixar de acompanhar e voltar, apenas eventos posteriores ao retorno serão notificados.

## Testes

Execute `npm test`. Para incluir os testes de persistência e concorrência, defina `TEST_MONGODB_URI` apontando para um replica set MongoDB de teste isolado; os testes criam e removem bancos temporários próprios.
