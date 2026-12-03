# Kova API

API Node.js para o site Kova, com MongoDB. Este projeto é independente do site e deve ser hospedado separadamente; o GitHub Pages não executa a API.

## Configuração

1. Instale Node.js 20 ou superior e execute `npm install` nesta pasta.
2. Crie um banco MongoDB vazio e configure a rede e um usuário de banco com as permissões necessárias. Não compartilhe nem publique a URI.
3. Copie `.env.example` para `.env` e preencha `MONGODB_URI`, `MONGODB_DB` e `ALLOWED_ORIGINS`. Informe origens completas do site, separadas por vírgula e sem caminhos ou barra final, por exemplo `https://usuario.github.io`. Para desenvolvimento, sirva o site por HTTP e inclua sua origem, por exemplo `http://localhost:5500`.
4. Execute `npm start` nesta pasta. A API cria os índices necessários na inicialização; erros de conexão impedem a inicialização.
5. Em produção, configure as mesmas variáveis no provedor de hospedagem da API. Use HTTPS e configure `TRUST_PROXY` com a quantidade exata de proxies confiáveis entre o cliente e a API; deixe `0` se a API receber conexões diretamente.
6. No projeto do site, configure `window.API_BASE_URL` em `js/config.js` com a URL HTTPS pública da API, sem barra final. Não inclua credenciais nesse arquivo.

O arquivo `.env` e o diretório `node_modules` não devem ser publicados. A limitação de tentativas de login é por IP e por processo; em hospedagens com múltiplas instâncias, configure limitação compartilhada no proxy ou provedor.

## Contas

Um administrador com acesso seguro ao ambiente da API cria as contas individualmente usando um terminal interativo nesta pasta, conectado ao mesmo banco:

```powershell
npm run create-user -- usuario solicitador
npm run create-user -- usuario comprador
npm run create-user -- usuario fornecedor CODIGODE16DIGITOS
```

Para fornecedores, substitua `CODIGODE16DIGITOS` pelo código hexadecimal real. Informe e confirme a senha quando solicitado, sem colocá-la no comando, no repositório ou em mensagens. Ela deve ter entre 12 e 128 caracteres.

Solicitadores criam pedidos; compradores criam e editam pedidos e alteram seu status; fornecedores só acessam pedidos vinculados ao código de sua conta, podendo alterar prazos e anexar notas fiscais. Todos os três perfis podem enviar mensagens nos pedidos acessíveis. Sem login, a consulta exige o código do fornecedor e não retorna mensagens ou notas.

## Testes

Execute `npm test`. Para incluir o teste de persistência real, defina `TEST_MONGODB_URI` apontando para um servidor MongoDB de teste isolado; o teste cria e remove um banco temporário próprio.
