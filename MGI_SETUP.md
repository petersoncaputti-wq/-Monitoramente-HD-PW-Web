# MGI

O painel usa `/mgi/chamados` e a permissão `mgi`. As rotas antigas e as permissões já cadastradas continuam aceitas. A tabela física `public.totvs_imports` foi preservada para manter o histórico sem migração. O histórico ZIP mantém o filtro original de categorias. A categoria MGI nesses arquivos é distinta e não entra no acumulado histórico. A confirmação de exclusão é `LIMPAR MGI`.



## XLSX detalhado e limpeza administrativa

### Consulta de chamados para integracoes

GET /api/data/mgi-imports usa o mesmo requireUser de /api/data/tickets:
sessao pelo cookie monitoramento_session, sem API key adicional. Retorna um
array JSON diretamente, com ticket_id, description, requester_organization
e opened_at. A chave de origem da data e Abertoem, gravada pelo importador
como YYYY-MM-DDTHH:mm:ss (sem fuso); a resposta preserva o dia como YYYY-MM-DD.
Datas ausentes ou fora desse formato ISO retornam null, sem inferir datas.

A consulta expande payload.tickets de todos os imports, sem filtro adicional
de sistema ou periodo. Imports ZIP sem tickets nao geram linhas. Cada ID
aparece uma vez, usando a importacao mais recente por imported_at, com desempate
por id da importacao e posicao do ticket. Chamados sem ID sao ignorados.
Descricao e organizacao ausentes retornam string vazia. A resposta e ordenada
por abertura decrescente (datas ausentes no final) e ticket_id; sem dados, [].
Esse endpoint consolidado e independente da selecao de versao no painel.

Validacao local: node scripts/test-mgi-data.mjs. Testa autenticacao real sem
cookie, contrato HTTP com sessao simulada, datas e duplicatas com banco simulado.
Nao requer migracao nem alteracao da tabela; usa a permissao SELECT existente.

O painel aceita o XLSX detalhado com ID, criacao, resolucao, status, descricao
e grupo. A interface importa o relatorio
completo, rotulado como multiplos sistemas. O filtro textual nao e classificacao
definitiva. O total numerico final do Excel nao e um ticket. IDs duplicados,
datas invalidas, arquivos acima de 10 MB e conteudo acima de 30 MB sao rejeitados.
Os textos integrais de detalhes nao sao armazenados.

Cada XLSX e preservado como uma importacao independente, inclusive no mesmo mes.
O painel abre por padrao Todos os chamados importados (XLSX), reunindo os IDs
unicos de todos os arquivos. Para IDs repetidos, prevalece a importacao mais
recente por imported_at e id. Chamados ausentes no novo arquivo sao preservados.
Arquivos individuais continuam disponiveis no seletor. Recortes mistos sao
rotulados como multiplos sistemas se algum arquivo usar o recorte completo.
GET /api/mgi/consolidated retorna essa base sem limite de meses/importacoes;
sem XLSX, retorna {id: 'consolidated', payload: null}.
Dados substituidos antes desta correcao exigem reimportacao do arquivo anterior.
Ao recuperar arquivos antigos, reimporte o arquivo atual por ultimo para manter
os status mais recentes nos IDs em comum.

Aberturas usam criacao; encerramentos usam
resolucao e status Closed/Resolved. Encerrados sem data nao entram em series nem
tempos. Pendentes sao os criados no periodo e nao finalizados na exportacao.
Tempo medio e mediana usam horas corridas. SLA permanece indisponivel.

DELETE /api/mgi exige administrador e JSON {"confirmation":"LIMPAR MGI"}.
Executa apenas DELETE FROM public.totvs_imports, preservando tabela, sequencia
e demais dados. O botao pede confirmacao textual; falhas preservam a tela.

Antes de publicar, execute npm run db:migrate-mgi com credenciais de migracao
e DB_APP_USER (ou DB_USER) do usuario da aplicacao. A migracao concede DELETE
apenas na tabela MGI, alem das permissoes de importacao existentes. Sem essa
permissao, o botao informa o bloqueio do banco. A migracao nao apaga dados.

Validacao: node scripts/test-mgi-detailed.mjs "C:/caminho/Report1789066001565.xlsx"
Testa o Excel de referencia, indicadores, autorizacao e limpeza com banco simulado.
Previa: npm run preview:mgi -- "C:/caminho/Report1789066001565.xlsx" 2026-09
O modo local usa arquivos, nao o Azure. Para uma previa independente, passe outra
pasta como terceiro argumento. Os detalhes abaixo descrevem o formato ZIP anterior.

Card na pagina inicial e rota /mgi/chamados. Usa os componentes visuais do PW,
com indicadores, grafico de colunas, rosca e tabela de categorias.

A evolucao mensal mostra ate 12 meses terminando no mes selecionado, usando
somente o acumulado de categorias do histórico ZIP salvo por mes. Lacunas aparecem como
sem importacao, nunca zero. Reimportacoes substituem a coluna mensal e nao
geram novos pontos. O historico misto do ZIP nao alimenta este grafico.

## Banco e atualizacao

A tabela public.totvs_imports foi criada no Azure pelo administrador durante
esta tarefa. O usuario da aplicacao recebeu SELECT, INSERT, UPDATE na tabela
e USAGE na sequencia; a leitura foi confirmada no terminal do App Service.
A migracao remove o indice mensal antigo totvs_imports_report_period_uidx e
cria totvs_imports_zip_period_uidx, unico apenas para payloads nao detalhados.
Nenhuma linha existente e excluida. Execute npm run db:migrate-mgi junto da
publicacao desta versao (suspenda importacoes durante a troca); a API anterior
usa o indice antigo e nao e compativel com o novo esquema.

Teste de regressao com PostgreSQL isolado (sem acessar Azure):

```powershell
npm install --prefix tmp/mgi-preview/sql-test --no-package-lock --no-save @electric-sql/pglite
node scripts/test-mgi-accumulation.mjs tmp/mgi-preview/sql-test/node_modules/@electric-sql/pglite/dist/index.js
```

Verifica migracao repetivel, preservacao do legado, arquivos do mesmo mes e de
meses diferentes, IDs repetidos, atualizacao de status, concorrencia, recortes,
autorizacao, isolamento do ZIP e limpeza.

Cada ZIP atualiza o acumulado do mes informado: ON CONFLICT (report_period)
substitui payload e datas. Meses diferentes permanecem separados. Apenas
categorias cujo rotulo corresponde ao filtro histórico sao armazenadas.
ZIPs, dados mistos e versoes semanais nao sao gravados na tabela.

A rota GET /api/mgi lista os meses; GET /api/mgi/:id retorna o acumulado;
POST /api/mgi?period=YYYY-MM recebe application/zip. Leitura exige sessao;
importacao exige administrador. A interface oferece selecao de um mes salvo.

## Origem e limites

Informe o mes selecionado na origem: os CSVs de categorias nao trazem periodo.
A data de Status_cargas.csv identifica a carga. O arquivo de categorias pode
ser um ranking parcial; o painel identifica seu total como aberturas
identificadas, nao como todos os chamados do sistema. SLA, encerramentos,
backlog, satisfacao e series mistas nao sao exibidos como indicadores MGI.
Limites: ZIP 10 MB, conteudo 20 MB e 100 entradas. Arquivos duplicados,
periodos invalidos e valores numericos invalidos sao rejeitados.

## Testes

npm run test:mgi -- "C:/caminho/Dashboard_Ecorodovias.zip"
node scripts/test-mgi-scope.mjs "C:/caminho/Dashboard_Ecorodovias.zip"
npm run build

Referencia: agosto/2026 tem 97 aberturas do histórico ZIP identificadas: 76 de erro,
12 de configuracao/ajustes e 9 de acesso. Testes verificam parsing, dados
persistidos pelo filtro histórico, ausencia distinta de zero, previsoes,
rotulos e graficos renderizados. As rotas rejeitam acesso sem sessao.

## Previa local

npm run preview:mgi -- "C:/caminho/Dashboard_Ecorodovias.zip" 2026-08

Disponivel em http://127.0.0.1:5175/. Usa um arquivo em tmp/mgi-preview,
ou a pasta passada como terceiro argumento. Este servidor escuta apenas
no computador local e nao acessa o banco de producao. Seu modo de acesso
direto existe apenas em desenvolvimento, nunca no build de producao.

## Publicacao

O fluxo existente em .github/workflows publica pushes da branch
azure-migration no App Service monitoramentohdpwdatabase. A conexao utiliza
as configuracoes DB_* do ambiente Azure. Executar npm run db:migrate-mgi
na publicacao desta correcao, inclusive em instalacoes existentes. Nao executar
db:migrate geral para publicar a tela. Suspender importacoes durante a troca
da versao e do indice, conforme a secao Banco e atualizacao.

Para uma nova instalacao, executar scripts/migrate-mgi.mjs com as
credenciais de migracao configuradas e conceder os mesmos privilegios ao
usuario da aplicacao. A migracao e transacional e nao apaga registros
antigos automaticamente se encontrar meses duplicados.
