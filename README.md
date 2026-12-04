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

## Contas

Um administrador com acesso seguro ao ambiente da API cria as contas de comprador usando um terminal interativo nesta pasta, conectado ao mesmo banco. O comando também pode criar diretamente contas de solicitador e fornecedor:

```powershell
npm run create-user -- usuario solicitador ID-DEPARTAMENTO[,OUTRO-ID]
npm run create-user -- usuario comprador
npm run create-user -- usuario administrador
npm run create-user -- usuario fornecedor CODIGODE16DIGITOS
```

Para fornecedores, substitua `CODIGODE16DIGITOS` pelo código hexadecimal real. Informe e confirme a senha quando solicitado, sem colocá-la no comando, no repositório ou em mensagens. Ela deve ter entre 12 e 128 caracteres.

Para solicitadores, informe um ou mais IDs de departamentos existentes, separados por vírgula e sem espaços. Um comprador deve primeiro cadastrá-los no site; os IDs e nomes também podem ser consultados em `GET /api/departments`. O perfil administrador tem as mesmas permissões de comprador e é criado pelo comando administrativo, não pelo cadastro público.

Novos solicitadores e fornecedores também podem solicitar cadastro pelo site. As contas ficam pendentes e não podem iniciar sessões ou usar sessões existentes até que um comprador as aprove na página **Cadastros**. O comprador pode recusar a solicitação; contas recusadas não permitem acesso e permanecem registradas, com o nome de usuário reservado. O administrador deve tratar pedidos de revisão diretamente no banco.

Antes de aprovar, o comprador deve verificar a identidade e o vínculo do fornecedor com o código informado por um canal confiável: qualquer pessoa que conheça o código pode fornecê-lo no cadastro. Compradores não podem ser criados pelo cadastro público. Contas já existentes e contas criadas pelo comando administrativo continuam autorizadas.

Compradores gerenciam os departamentos no site. Novos solicitadores precisam selecionar pelo menos um departamento, e compradores podem revisar essa seleção ao aprovar. Departamentos vinculados a qualquer conta, inclusive pendente ou recusada, não podem ser excluídos. Contas antigas continuam acessíveis sem migração; cadastros pendentes antigos precisam receber departamentos na aprovação. O cadastro de solicitadores, a revisão e a exclusão de departamentos usam transações MongoDB para evitar vínculos inconsistentes.

Compradores e administradores também cadastram unidades de medida, itens e licitações. Cada item de licitação possui quantidade total e limites individuais por departamento, cuja soma não pode exceder o total. As quantidades aceitam até três casas decimais. Departamentos usados em licitações não podem ser excluídos e limites já consumidos não podem ser reduzidos ou removidos.

Novos pedidos exigem `tenderId`, `departmentId` e `catalogItemId` em cada item. Solicitadores devem pertencer ao departamento selecionado. Pedidos pendentes, abertos e concluídos consomem o saldo desde a criação; edições de quantidades recalculam o consumo, sem permitir mudar a licitação ou o departamento. A validação e a gravação são transacionais para evitar ultrapassagens concorrentes. Pedidos antigos sem esses vínculos continuam editáveis e não são contabilizados em licitações. As rotas autenticadas `/api/units`, `/api/catalog-items` e `/api/tenders` disponibilizam os cadastros; `/api/tenders/:id/availability?departmentId=...` consulta o saldo.

O cadastro público também é limitado por IP e por processo. Em hospedagens com múltiplas instâncias, configure limitação compartilhada no proxy ou provedor.

Solicitadores criam pedidos; compradores criam e editam pedidos e alteram seu status. Novos pedidos são pendentes até um comprador liberá-los como `em aberto`. Fornecedores só acessam pedidos liberados vinculados ao código de sua conta, podendo alterar prazos e anexar notas fiscais; pedidos concluídos permanecem acessíveis. Todos os três perfis podem enviar mensagens nos pedidos acessíveis. Sem login, a consulta exige o código do fornecedor e não retorna pedidos pendentes, mensagens ou notas. Os status de pedidos antigos são preservados.

Na criação, `tipo_documento` deve ser `AF` ou `OS`; o campo `AF` contém o número, somente dígitos, e pode ficar vazio. O comprador confirma ou altera tipo e número no PATCH de status. Um pedido pendente deve passar por `em aberto` antes de ser concluído. A liberação define `identificado: true`, preservado na reabertura; o ID interno `PED-...` não muda. Registros antigos sem tipo ou com número não numérico exigem correção, sem presumir AF ou OS. Um pedido identificado não pode ser editado sem tipo e número.

O código do documento combina tipo, número e o ano de `data`, como `AF8235.2026`; zeros à esquerda são removidos do código. Um índice único impede repetir o mesmo tipo, número e ano, inclusive entre pedidos pendentes cujo número já foi informado. Depois da liberação, códigos antigos permanecem reservados e válidos se o documento for corrigido. Pedidos antigos sem tipo não podem ser identificados automaticamente e não reservam código até serem atualizados.

Novas mensagens registram o usuário, seu nome e perfil no momento do envio. Mensagens antigas sem esses dados continuam disponíveis sem atribuição presumida. Alterações de prazo, conclusão/reabertura e inclusão de nota geram mensagens do sistema; não há eventos retroativos. O anexo exige o campo `numero` (1 a 50 caracteres) além do arquivo. O anexo e sua mensagem são gravados na mesma transação e incrementam a versão do pedido.

## Testes

Execute `npm test`. Para incluir os testes de persistência e concorrência, defina `TEST_MONGODB_URI` apontando para um replica set MongoDB de teste isolado; os testes criam e removem bancos temporários próprios.
