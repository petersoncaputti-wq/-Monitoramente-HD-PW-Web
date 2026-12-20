# Chamados Kartado — primeira versão

A tela `/kartado/chamados` fica ao lado de Auditoria, Saúde e Acompanhamento Eco. Administradores podem cadastrar e editar chamados; usuários autenticados podem consultar. Dentro das unidades da Auditoria, a aba Chamados consulta a mesma base pelo identificador da unidade e oferece acesso ao cadastro central.

Campos: número, unidade, assunto, descrição, abertura, status, prioridade, solicitante, responsável e solução/observações. O número é único por unidade. Encerrar registra a data de fechamento; reabrir remove essa data. Os filtros e indicadores consideram a data de abertura e o status atual. A listagem tem paginação de 20 registros.

## Preparação do banco

Configure `DB_HOST`, `DB_NAME`, `DB_MIGRATION_USER` e `DB_MIGRATION_PASSWORD` no ambiente local, além de `DB_APP_USER` ou `DB_USER` para conceder acesso ao usuário da aplicação. Execute:

```powershell
npm run db:migrate-kartado-tickets
```

Publique o frontend e o backend juntos e reinicie o servidor. A migração é aditiva e pode ser executada novamente. Sem a tabela, a API retorna uma mensagem de indisponibilidade.

## Verificação

```powershell
npm run test:kartado-tickets
npm run build
```

Os testes usam PostgreSQL embarcado (PGlite), sem modificar o banco do ambiente, e verificam persistência, isolamento das consultas por unidade, duplicidade, autenticação, permissões, validação e encerramento/reabertura.

Esta versão trabalha com cadastro manual. Importação de arquivos, anexos, regras de SLA e sincronização externa ficam para versões posteriores.

## Indicadores e finalização

O campo Fechamento (data e hora) fica sempre visível no formulário e é habilitado ao selecionar Encerrado. Informe a data e hora real de fechamento. O formulário sugere o momento atual e preserva o fechamento ao editar. A API rejeita fechamento futuro ou anterior à abertura. Reabrir remove a finalização. O campo `closed_at` já existe; não é necessária nova migração.

Os filtros definem o recorte pela abertura. Finalizados representam os chamados desse recorte atualmente encerrados, mesmo que o fechamento ocorra fora do período de abertura. Pendências refletem o status atual. Escalados possuem Chamado Kartado preenchido após remover espaços. Os cartões filtram a lista e a exportação sem alterar os gráficos.

Média, mediana e faixas de resolução usam horas corridas entre abertura e fechamento, somente de encerrados com datas válidas. A idade dos pendentes usa dias corridos até o momento atual. A evolução mostra até 12 meses consecutivos até a última movimentação do recorte. Assuntos recorrentes agrupam texto exato, pois não há categoria estruturada de motivo. O SLA considera 8 horas úteis, de segunda a sexta, 08h–12h e 13h–17h, no fuso de São Paulo, sem descontar feriados (mesmo expediente do PW). O percentual usa encerrados com datas válidas; pendentes acima do prazo aparecem em indicador separado. Exatamente 8 horas ainda está dentro do SLA.

Verificação dos cálculos: `node scripts/test-kartado-tickets-kpis.mjs` (Node 24).

O campo **Chamado Kartado** é uma referência de texto opcional de até 100 caracteres, independente do número do chamado. Ele aparece no cadastro, edição, lista, detalhes e busca. Execute novamente a migração acima para adicionar `kartado_case_number` às bases existentes; os registros anteriores recebem texto vazio.

## Notificações por e-mail

O **Responsável** é escolhido entre os administradores ativos (`GET /api/kartado-tickets/responsibles`) e fica gravado em `responsible_id`; `responsible` guarda o nome exibido. Chamados antigos com responsável em texto livre continuam aparecendo, mas não recebem e-mail até um administrador ser selecionado. Um responsável que deixe de ser admin continua válido nas edições do mesmo chamado. Execute novamente `npm run db:migrate-kartado-tickets` para adicionar a coluna. Em produção o banco fica em rede privada: logo após o deploy, rode `node scripts/migrate-kartado-tickets.mjs` pelo SSH do App Service (o script e o SQL vão no pacote). Até a migração rodar, a consulta funciona, mas salvar chamados retorna 503.

Quem fez a ação nunca recebe o próprio aviso:

- **Criação**: o responsável recebe "Chamado atribuído a você".
- **Alteração pelo responsável**: o criador recebe as mudanças (campo: antes → depois).
- **Alteração pelo criador**: o responsável recebe.
- **Alteração por outro admin**: criador e responsável recebem.
- **Troca de responsável**: o novo recebe a atribuição; o anterior é avisado da transferência.
- Salvar sem mudanças não envia nada.

O envio acontece depois de gravar, em segundo plano: falha de SMTP é registrada no log (`[chamados-kartado]`) e não afeta o chamado. O e-mail traz o link `/kartado/chamados?chamado=<id>`, que abre os detalhes. Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` e, opcionalmente, `APP_PUBLIC_ORIGIN` nas App Settings (ver `.env.example`). Sem `SMTP_HOST`/`SMTP_FROM`, as notificações ficam desligadas.
