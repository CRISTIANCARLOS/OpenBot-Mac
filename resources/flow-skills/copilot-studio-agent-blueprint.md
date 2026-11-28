---
name: copilot-studio-agent-blueprint
description: Blueprint arquitetural e operacional completo para criação, migração e governança de Agentes Copilot Studio Standard, fluxos Power Automate com AI Builder OCR e sistemas de auditoria Compliance/operacional. Use ao desenvolver, migrar, debugar ou integrar bots no Dataverse, pipelines de OCR de PDF, varredura de pendências Compliance e fluxos com aprovações no Teams.
---

# 🛡️ Power Platform & Copilot Studio Compliance Blueprint

Framework de engenharia, arquitetura e troubleshooting para automação avançada no ecossistema Microsoft Power Platform (Copilot Studio, Power Automate Cloud Flows, Dataverse, AI Builder) integrado à governança de Saúde e Segurança do Trabalho (Compliance) e padrões operacionais industriais (Enterprise / Enterprise / operacional).

---

## 🏗️ 1. Arquitetura de Agentes no Copilot Studio & Dataverse

### 1.1. Agente Standard vs. Agente Lite (`isLightweightBot`)
| Critério | Agente Standard (Recomendado) | Agente Lite (Legado / Maker) |
|---|---|---|
| `isLightweightBot` | `false` | `true` |
| `recognizer` | `GenerativeAIRecognizer` | `CLICopilotRecognizer` |
| `isAgentConnectable` | `true` | Muitas vezes `false` |
| Conector Power Automate | Suporte pleno via `InvokeAgent_V2` e `ExecuteCopilotAsyncV2` | **Incompatível / Falha de execução** |
| Capacidades de IA | Modelo configurável (`Opus48`, GPT-4o), Skills modulares, Knowledge Sources | Restrito a fluxos internos de maker |

### 1.2. Mapeamento de Componentes Dataverse (`botcomponents`)
Toda a configuração de um agente Standard é decomposta na tabela Dataverse `botcomponents` vinculada por `_parentbotid_value`:
- **`componenttype: 15` — `GptComponentMetadata`**: Instruções mestre do bot (`instructions`), modelo base (`aISettings.model.modelNameHint: Opus48`), configurações de temperatura e moderação de conteúdo.
  ```yaml
  kind: GptComponentMetadata
  displayName: Assistente Compliance
  instructions: |-
    [Instruções do agente]
  aISettings:
    model:
      modelNameHint: Opus48
  ```
- **`componenttype: 16` — `KnowledgeSourceConfiguration`**: Fontes de dados corporativas (Dataverse, Web, PDFs indexados; manter `statecode: 1` desativado para fontes legadas do SharePoint quando migrado para Dataverse relacional puro).
- **`componenttype: 9` — `TaskDialog`**: Ferramentas e ações de conector (`InvokeConnectorTaskAction`), como consultas e upserts no Microsoft Dataverse (`ListRecordsWithOrganization`, `GetItemWithOrganization`, `CreateRecordWithOrganization`, `UpdateRecordWithOrganization`).
- **`componenttype: 9` — `AgentDialog`**: Subagentes especialistas e habilidades modulares (`InlineAgentSkill` / `OnToolSelected`).
- **`componenttype: 9` — `AdaptiveDialog`**: Tópicos de controle de conversação (`ConversationStart`, `Fallback`, `OnError`, `Search`, etc.).
- **`componenttype: 18` — `BotSettings`**: Parâmetros de telemetria e coleta de feedback.

> [!CAUTION]
> ### ⚠️ A Armadilha de Compilação do `PvaPublish` (Expressões e Chaves Literais)
> Na compilação do Copilot Studio Standard (`PvaPublish`), caracteres `{` e `}` dentro do campo `instructions` do componente GPT (`componenttype: 15`) são interpretados pelo compilador de expressões Power Fx como variáveis dinâmicas.
> - **Erro Fatal:** `ExpressionError: UnexpectedCharacter` / `PublishBotFailed`.
> - **Regra Anti-Falha:** NUNCA insira interpolações literais como `{body(...)['TEXT']}` ou chaves de formatação dentro das instruções fixas do agente. O conteúdo textual bruto do documento (OCR) deve ser injetado **dinamicamente no tempo de execução via campo `body/prompt`** na chamada do conector no fluxo.

### 1.3. Requisitos Críticos de Criação, Camadas de Solução & Publicação no Dataverse
1. **Limite Estrito de 42 Caracteres no Nome do Bot:**
   - O campo `name` na entidade `bots` não pode exceder 42 caracteres. Nomes mais longos geram erro HTTP 400 (código 10004 `OrganizationUniqueNameNotValid`).
2. **Modo de Autenticação Integrada Obrigatório (`authenticationmode: 2` e `authenticationtrigger: 1`):**
   - Agentes Standard integrados aos canais Copilot/Teams exigem autenticação integrada. Configurar `authenticationmode: 1` impede a publicação com o erro:
   `Publish not allowed. Only Authentication mode Integrated is supported for copilot chat`.
3. **Delay de Provisionamento Pré-Publicação:**
   - Após criar o registro do bot e seus tópicos essenciais, aguarde de 15 a 30 segundos para que o tenant conclua o provisionamento da aplicação (`provisioningStatus: "Provisioned"`, `state: "Synchronized"`). Chamar `PvaPublish` antes desse estado causa conflito de concorrência (`ExternalServiceException`).
4. **Camadas de Solução (`Managed` vs `Active`) em `botcomponents`:**
   - Se um `botcomponent` possuir uma camada de Solução Gerenciada (*Managed*) acima da camada base e não houver uma camada não gerenciada ativa (*Active*), um `PATCH /api/data/v9.2/botcomponents(<id>)` pode retornar `HTTP 204` sem alterar o valor efetivo lido pelo runtime.
   - **Verificação Obrigatória:** Sempre execute um `GET /api/data/v9.2/botcomponents(<id>)?$select=data,name` imediatamente após o `PATCH` para confirmar que a alteração persistiu na camada `Active` (ou importe via `ImportSolution` se bloqueado por camada gerenciada).

### 1.4. Ciclo de Publicação Programática via Dataverse API (Bound Action)
A ação `PvaPublish` é **vinculada (*bound*)** à entidade `bots`:
```http
POST https://<org>.crm.dynamics.com/api/data/v9.2/bots(<GUID_DO_BOT>)/Microsoft.Dynamics.CRM.PvaPublish
Authorization: Bearer <Dataverse_Token>
Content-Type: application/json

{}
```
*Verificação:* Consultar `bots(<GUID_DO_BOT>)?$select=publishedon,statuscode,synchronizationstatus` até que `publishedon` seja atualizado e `lastFinishedPublishOperation.status == "Succeeded"`.

---

## 🗄️ 1.6. Arquitetura Relacional Dataverse Cross-Environment & Filtragem Server-Side (`fetchXml`)

Quando o bot do Copilot Studio reside no Ambiente A (ex.: `https://org-enterprise.crm.dynamics.com`) e as tabelas relacionais de Compliance residem no Ambiente B (`https://org-enterprise.crm.dynamics.com` — `GOVERNANCA_corp_RELACIONAL`):

### 1.6.1. Tabelas Relacionais Oficiais Compliance no Dataverse (`org-enterprise`)
| Entidade | `entityName` (`ManualTaskInput` - Plural) | `<entity name="...">` (`fetchXml` - Singular) | Chave Primária | Colunas Princomiteis |
|---|---|---|---|---|
| **Colaboradores (Matriz)** | `corp_employees` | `corp_employees` | `corp_employeesid` | `corp_nomecolaborador`, `corp_empresa`, `corp_funcao`, `corp_statusportaria`, `corp_statusaso`, `corp_validadeaso`, `corp_statusintegracao`, `corp_resumopendencias`, `corp_idsharepoint` |
| **Documentos Compliance** | `corp_documents` | `corp_documents` | `corp_documentsid` | `corp_titulo`, `corp_nomefuncionario`, `corp_empresa`, `corp_tipodocumento`, `corp_norma`, `corp_datarealizacao`, `corp_datavencimento`, `corp_statusauditoria`, `corp_observacoes`, `corp_chavedocumento` |
| **Planos de Ação** | `corp_actionplans` | `corp_actionplans` | `corp_actionplansid` | `corp_titulo`, `corp_funcionario`, `corp_empresa`, `corp_tipopendencia`, `corp_norma`, `corp_statusacao`, `corp_prioridade`, `corp_prazoregularizacao`, `corp_acaorecomendada` |

### 1.6.2. Prevenção de `HTTP 404 (Segment not found)` e `ConnectionReferenceNotFound`
1. **Roteamento Cross-Environment (`ListRecordsWithOrganization`):**
   - NUNCA utilize `operationId: ListRecords` ou `organization: default.cds` quando as tabelas estiverem em outro ambiente Dataverse — isso consulta o ambiente local do bot e falha com:
     `HTTP 404: Resource not found for the segment 'corp_documents'`.
   - Utilize sempre as operações `WithOrganization` (`ListRecordsWithOrganization`, `GetItemWithOrganization`, `CreateRecordWithOrganization`, `UpdateRecordWithOrganization`) passando `organization: https://org-enterprise.crm.dynamics.com` como `ManualTaskInput`.
2. **Vínculo de `connectionreference` (`ConnectionReferenceNotFound`):**
   - Toda `connectionReferenceLogicalName` referenciada nos `TaskDialog` do bot DEVE:
     1. Existir na tabela `connectionreferences` do ambiente onde o bot roda (com `connectionid` válido para `shared_commondataserviceforapps`);
     2. Estar associada ao registro do bot via relacionamento N:N `bots(<botid>)/bot_connectionreference/$ref`;
     3. Estar declarada no bloco `<connectionreferences>` do `customizations.xml` da solução não gerenciada.

> [!CAUTION]
> ### 🚨 A Dupla Armadilha do `TaskDialog` e do `PvaPublish`: Parâmetros Ocultos vs. `InvalidPropertyPath` (`$filter`)
> 1. **Parâmetros Opcionais Ocultos do LLM:** Em um `TaskDialog` (`InvokeConnectorTaskAction`), qualquer parâmetro opcional do conector (`required: false` no Swagger) que **não** esteja explicitamente declarado na lista `inputs:` do YAML **é 100% invisível para o LLM em tempo de execução**. Se `inputs:` contiver apenas `organization` e `entityName` (`ManualTaskInput`), o LLM jamais conseguirá enviar filtros — mesmo que o prompt ordene — e baixará a tabela inteira com todas as 35+ colunas de sistema do Dataverse, estourando `BadRequest: ContextTokenLimitExceeded` na API da Anthropic!
> 2. **Rejeição de `$` pelo Compilador `PvaPublish`:** O compilador do Copilot Studio valida `propertyName` contra uma gramática estrita de caminhos de propriedade e **rejeita qualquer nome iniciado por `$`** (`$filter`, `$select`, `$top`, `$orderby`) durante o `PvaPublish` com o erro fatal:
>    `ErrorCode: InvalidPropertyPath — "The specified property path for 'PropertyName' is invalid or does not exist in the target object."`
> 3. **A Solução Canônica Definitiva — `propertyName: fetchXml` (`AutomaticTaskInput`):**
>    A operação `ListRecordsWithOrganization` do conector Dataverse possui o parâmetro nativo `fetchXml` (alfanumérico, sem `$`), que compila perfeitamente no `PvaPublish` com `shouldPromptUser: false` e executa **toda a filtragem SQL (`<filter>`), projeção de colunas (`<attribute>`) e paginação (`top="25"`) diretamente no servidor SQL do Dataverse ANTES de entregar os dados ao modelo!**

### 1.6.3. Template Canônico de `TaskDialog` com `fetchXml` Server-Side
```yaml
kind: TaskDialog
modelDisplayName: Dataverse - Consultar Documentos Compliance (corp_documents)
modelDescription: "FILTRAGEM SQL SERVER-SIDE OBRIGATÓRIA VIA fetchXml NO DATAVERSE: Consultar documentos na tabela corp_documents. É ESTRITAMENTE OBRIGATÓRIO preencher o parâmetro fetchXml com <fetch top='25'><entity name='corp_documents'><attribute .../><filter>...</filter></entity></fetch> para que o banco de dados Dataverse filtre os registros e selecione apenas as colunas necessárias no servidor ANTES de retornar os dados ao modelo."
outputs:
  - propertyName: value
action:
  kind: InvokeConnectorTaskAction
  connectionReference: new_EnterpriseAssistantAgent.shared_commondataserviceforapps.shared-commondataser-2f60a443-54ff-44db-8504-492c2dd8b998
  connectionProperties:
    mode: Invoker
  operationId: ListRecordsWithOrganization
  inputs:
    - kind: ManualTaskInput
      propertyName: organization
      value: https://org-enterprise.crm.dynamics.com
    - kind: ManualTaskInput
      propertyName: entityName
      value: corp_documents
    - kind: AutomaticTaskInput
      propertyName: fetchXml
      description: "OBRIGATÓRIO: Query FetchXML server-side executada no SQL do Dataverse ANTES de retornar dados ao modelo. Sempre inclua top='25' (ou top='50'), <attribute name='...'/> apenas para as colunas necessárias (nunca retorne todas as colunas) e <filter type='and'><condition .../></filter> quando filtrar por pessoa, empresa, norma ou status."
      shouldPromptUser: false
```

### 1.6.4. Disciplina de Escopo de Ferramentas (Proibição de Varredura Multi-Tabela Desnecessária)
- **Se o usuário perguntar apenas os documentos/certificados de uma pessoa** (ex.: *"liste os docs do colaborador"*): o agente deve chamar **APENAS** a ferramenta de `corp_documents` com `fetchXml` filtrado por `<condition attribute="corp_nomefuncionario" operator="like" value="%JOAO%"/>`.
- **NUNCA** dispare chamadas simultâneas para `corp_employees`, `corp_documents` e `corp_actionplans` em perguntas simples de uma única entidade.
- **NUNCA** inclua instruções de "Fallback com `$top: 200` sem filtro para varrer em memória" nos prompts de agentes conectados ao Dataverse.

---

## ⚡ 2. Engenharia de Fluxos Power Automate & AI Builder OCR

### 2.1. Substituição do Legado `Extract` por AI Builder OCR Nativo
Substituir chamadas instáveis de `InvokeDefinition` (conector de agentes) pelo modelo pré-construído de Reconhecimento de Texto (*Text Recognition*) do AI Builder:

```mermaid
flowchart LR
    A[📄 Obter Conteúdo PDF] --> B[👁️ AI Builder OCR<br/>Text Recognition]
    B --> C[📝 Compor Texto Extraído<br/>coalesce fullText / results]
    C --> D[🤖 InvokeAgent_V2<br/>Agente Standard Copilot Studio]
    D --> E{Avaliar Parecer<br/>result / message}
    E -->|Válido| F[✅ Gravar SharePoint Concluído]
    E -->|Vazio| G[❌ Gravar SharePoint Falha]
```

#### Definição da Ação AI Builder OCR:
```json
"Extrair_Texto_PDF_AI_Builder": {
  "type": "OpenApiConnection",
  "inputs": {
    "parameters": {
      "recordId": "86419a67-205a-454f-b6fc-601394f2786d",
      "item/requestv2/base64Encoded": "@body('Obter_conteúdo_de_arquivo')"
    },
    "host": {
      "apiId": "providers/Microsoft.ProcessSimple/operationGroups/aibuilder",
      "operationId": "aibuilderpredict_textrecognition",
      "connectionName": "shared_commondataserviceforapps"
    }
  }
}
```

#### Tratamento de Saída Robusto (`Compose`):
```json
"Compor_Texto_Extraido_PDF": {
  "type": "Compose",
  "inputs": "@coalesce(outputs('Extrair_Texto_PDF_AI_Builder')?['body/responsev2/predictionOutput/fullText'], string(outputs('Extrair_Texto_PDF_AI_Builder')?['body/responsev2/predictionOutput/results']))"
}
```

#### Chamada ao Agente Copilot Studio (`InvokeAgent_V2`):
```json
"Analisador_anexo_I_desk": {
  "runAfter": { "Compor_Texto_Extraido_PDF": ["Succeeded"] },
  "type": "OpenApiConnection",
  "inputs": {
    "parameters": {
      "body/prompt": "@{outputs('Compor_Texto_Extraido_PDF')}",
      "body/agentId": "new_DocumentAnalystAgent"
    },
    "host": {
      "apiId": "/providers/Microsoft.PowerApps/apis/shared_agentnode",
      "connectionName": "shared_agentnode",
      "operationId": "InvokeAgent_V2"
    }
  }
}
```

### 2.2. Referências de Conexão Obrigatórias no Ambiente (`connectionReferences`)
- **SharePoint:** `shared_sharepointonline`
- **Agentes Copilot Studio:** `shared_agentnode`
- **Dataverse & AI Builder:** `shared_commondataserviceforapps`
- **Teams:** `shared_teams`
- **Aprovações:** `shared_approvals`

---

## 🩺 3. Pipeline de Varredura e Auditoria Compliance (Cowork Compliance)

### 3.1. Mitigação do Limite de Paginação do SharePoint & Estouro de Tokens
- **Problema:** A leitura direta de listas extensas (`Compliance_Matrix`, `Compliance_Matrix`) via conector SharePoint padrão trunca em 100/200 itens (`@odata.nextLink`), gerando diagnósticos falsos de conformidade ou ausência.
- **Solução:**
  1. Habilitar paginação nas configurações do nó (`Pagination: true`, `Threshold: 5000`);
  2. Implementar nós de **Compactação de Payload** (`Select` / `Compose`) antes de submeter ao modelo de linguagem: extrair exclusivamente os campos vitais (`ID`, `Funcionario`, `TipoDocumento`, `DataRealizacao`, `DataVencimento`, `StatusAuditoria`, `LinkArquivo`), descartando metadados pesados de SharePoint.

### 3.2. Regras de Vigência & Marcos Temporais Críticos
- **CORP (Atestado de Saúde Ocupacional):**
  - Marco de 90 dias (programação e agendamento de exame com antecedência preventiva);
  - Marco de 30 dias (alerta de urgência operacional);
  - Marco de 5 dias (alerta crítico impeditivo).
- **Treinamentos & Normas Regulamentadoras:**
  - **NR-18:** Bienal (24 meses após `DataRealizacao`).
  - **ISO-9001 / ISO-9001:** Vigência conforme carga horária e validade documental explícita do certificado.
  - **NR-06 (Ficha de EPI):** Não possui data de vencimento legal prefixada; conferir CA (Certificado de Aprovação) e coerência da data de entrega (bloquear datas futuras incoerentes).

### 3.3. Integridade de Auditoria (Princípio Anti-Alucinação)
> [!IMPORTANT]
> - NUNCA transformar status `NaoConforme` em `Conforme` por inferência de IA sem evidência física de reemissão documental.
> - Pendências formais (falta de assinatura médica, ausência de CA, inconsistência de datas) dependem de reemissão pelo emitente, não de edição de dados no cadastro.
> - Se o nome do arquivo divergir da data impressa no documento (`11.07.27` vs `11/08/2027`), prevalece sempre a data comprovada pelo corpo do documento.

### 3.4. Tratamento de Propostas de Adequação (`propostas[]`)
Ao processar propostas de correção cadastral no SharePoint:
- O agente deve emitir array estruturado com `id > 0`, `campo`, `valorAnterior`, `valorProposto` e `evidencia`.
- **Condição de Segurança (`Cond_Proposta_Valida`):** Sempre verificar se `length(propostas) > 0` antes de iterar loops de aprovação no Teams (`Aguardar_Aprovacao_Adequacao_SST`), prevenindo erros de execução quando a base já estiver saneada.

---

## 📋 4. Padrões Operacionais operacional / Enterprise (Template Padrão / PE)

Ao analisar Procedimentos Executivos (PE / Template Padrão) segundo `040.010.040.025.PR`:
1. **Estrutura de Saída em Dois Blocos:**
   - **Bloco 1 — Parecer Técnico Executivo:** Recomendação (Aprovado / Aprovado com Ressalvas / Rejeitado), Motivo claro e Providências para o gestor.
   - **Bloco 2 — Procedimento Passo a Passo Sugerido:** Etapas sequenciais de campo com recomendações de segurança específicas por fase.
2. **As 21 Lições Aprendidas Recorrentes da operacional:**
   - Conferir se todas as assinaturas estão preenchidas antes do envio (evitar aprovação pré-preenchida).
   - Bloqueio LOTO: Nunca aceitar raqueteamento/drenagem "N/A" em tie-ins ou aberturas de linha de produto.
   - Trabalho a Quente: Qualquer centelha em área crítica exige SQ-EAC, observador de segurança e explosimetria contínua.
   - Içamento: Carga suspensa exige plano de rigging assinado, raio de operação, patolamento e isolamento (cordas apenas como cabo-guia).
   - Segregação de frentes de serviço (evitar cobrir múltiplas frentes simultâneas em um único PE).

---

---

## 🔧 6. Padrões de Estabilização & Anti-Regressão em Fluxos Power Automate

### 6.1. Proteção Defensiva contra Limite de 255 Caracteres (URLs do SharePoint)
- **Problema:** Colunas de linha única de texto do SharePoint (`item/LinkArquivo` ou campos de links corporativos) rejeitam strings superiores a 255 caracteres com erro `HTTP 400 Bad Request`.
- **Regra Padrão Anti-Falha:** NUNCA atribuir links brutos diretamente. Utilizar validação condicional de tamanho:
  - Se `length(link) <= 255`: manter o link direto do documento;
  - Se `length(link) > 255`: chavear para o link canônico curto do formulário de exibição do SharePoint (`DispForm.aspx`):
    ```powerautomate
    @if(
      greater(length(coalesce(triggerOutputs()?['body/{Link}'], '')), 255),
      concat('https://<tenant>.sharepoint.com/teams/<site>/<biblioteca>/Forms/DispForm.aspx?ID=', string(triggerOutputs()?['body/ID'])),
      triggerOutputs()?['body/{Link}']
    )
    ```

### 6.2. Upsert Resiliente e Proteção contra Conflito de Chave Única (`ChaveDocumento`)
Ao realizar operações de *Upsert* (obter item existente $\rightarrow$ se existir: atualizar; senão: criar) em listas SharePoint com colunas de chave única:
1. **Filtro OData na Coluna Correta:**
   - O `$filter` da ação `GetItems` deve filtrar estritamente pela coluna de negócio de chave única (ex: `ChaveDocumento eq '<chave>'`), nunca por colunas acessórias que possam estar nulas.
2. **A Regra de Ouro de Escape de Aspas Simples (4 e 6 Aspas):**
   - No motor de expressões do Power Automate, strings delimitadas por aspas simples exigem escape dobrado:
     - Para representar **uma aspa simples literal isolada** no final do `concat`, use **exatamente 4 aspas simples (`''''`)**.
     - O uso de 3 aspas (`'''`) causa o erro fatal de compilação: `TemplateValidationError: the string constant at position 'X' is not terminated`.
     - No `replace`: use 4 aspas (`''''`) no argumento de busca e 6 aspas (`''''''`) no argumento de substituição para gerar duas aspas escapadas `''`.
     - **Expressão canônica validada:**
       ```powerautomate
       @concat('ChaveDocumento eq ''', replace(string(outputs('IdControlecorp_Registro')), '''', ''''''), '''')
       ```
3. **Referência a Saídas de Ações `Compose`:**
   - **Correto:** `@outputs('NomeDaAcao')`
   - **Incorreto:** `@body('NomeDaAcao')?['outputs']` (retorna `null` silenciosamente, deixando campos vazios no SharePoint).
   - NUNCA permitir quebras de linha acidentais (`\n`) no valor gravado no campo de chave.
4. **Condição `If Exists` Defensiva:**
   - Testar simultaneamente `length(body('GetItems')?['value']) > 0` e comparar a chave via `coalesce` (`ChaveDocumento`, `IdControleSST`) para garantir compatibilidade retroativa com registros legados.

### 6.3. Atualização Programática de Fluxos via Dataverse Web API
Em ambientes corporativos ou governados onde o editor Maker pode travar ou introduzir alterações indesejadas:
- Os fluxos de solução residem na tabela `workflows` do Dataverse.
- **Requisição de Patch:**
  ```http
  PATCH https://<org>.crm.dynamics.com/api/data/v9.2/workflows(<GUID_DO_WORKFLOW>)
  Authorization: Bearer <Dataverse_Token>
  Content-Type: application/json
  If-Match: *

  {
    "clientdata": "<JSON_ESCAPADO_DO_CLIENTDATA>"
  }
  ```
- **Sincronismo Obrigatório entre Engine e Designer:** Ao alterar qualquer nó em `clientdata.properties.definition.actions`, atualize simultaneamente o nó visual correspondente em `clientdata.properties.definition.triggers.<triggerName>.metadata.associatedData.graph.nodes[nodeId]` (parâmetros, condições e referências) para evitar corrupção da visualização no designer.

### 6.4. Ciclo de Webhooks de Aprovação e Conferência Humana
- Ações `OpenApiConnectionWebhook` (`Conferencia_humana_sst`) criam registros gerenciados nas entidades `msdyn_flow_approvals` e `msdyn_flow_approvalrequests` do Dataverse e suspendem a execução (`status: Waiting`).
- O fluxo permanece em `Running` até que o aprovador responda no Teams/Outlook ou via API (`approvalResponses` com `response: "Approve"`).
- O fluxo reativa automaticamente a partir da ação `Decisao_Conferencia`, continuando o processamento sem perda de contexto.

### 6.5. O Perigo de Serialização Aninhada de Campos Choice do SharePoint (`PatchItem`) & Carga Mínima
- **Problema de Corrupção em Cascata:**
  - Em leituras `GetItems`, o SharePoint retorna campos de Escolha (*Choice*) como objetos estruturados:
    `{"@odata.type": "#Microsoft.Azure.Connectors.SharePoint.SPListExpandedReference", "Id": 0, "Value": "Opcao"}`.
  - Se uma ação posterior de `Update item` (`PatchItem`) mapear esse campo diretamente para `item/<ColunaChoice>/Value` usando `@first(...)['ColunaChoice']` (o objeto) em vez da propriedade textual `@first(...)['ColunaChoice']?['Value']`:
    - O conector serializa o JSON do objeto como texto dentro do `Value`, gravando `{"Value": "{\"@odata.type\": ...}"}`.
    - Em execuções ou reprocessamentos subsequentes, o valor é re-serializado sucessivamente, violando a lista de opções válidas da coluna do SharePoint e estourando o erro fatal:
      `HTTP 400 Bad Request: "Valor inválido para opção. Um campo de opção contém dados inválidos. Verifique o valor e tente novamente."`
- **Princípio da Carga Útil Mínima (*Minimal Patch Payload*):**
  - A operação `PatchItem` do SharePoint atualiza exclusivamente os campos explicitamente informados no payload de entrada, preservando intactos todos os demais campos do item na lista.
  - Nós complementares de atualização (ex: `Atualizar_LinkArquivo_Compliance_Matrix`) **NUNCA** devem carregar ou remapear todas as 40+ colunas da lista original.
  - Devem conter **estritamente**:
    1. Metadados de localização: `dataset`, `table`, `id`.
    2. Campo obrigatório de integridade: `item/Title` (se exigido pela lista).
    3. O campo alvo específico da alteração: ex: `item/LinkArquivo`.
  - Isolar o payload reduz o risco de regressão a zero e elimina tráfego desnecessário na API do SharePoint.

### 6.6. Sensibilidade de Caixa (Case-Sensitivity) no SharePoint OData v1 e Normalização com `toUpper(...)`
- **Comportamento Estrito do SharePoint REST v1:** Consultas OData comparando colunas de texto (ex.: `Title eq 'valor'`) são **estritamente sensíveis a maiúsculas e minúsculas**.
- **O Risco Crítico de Duplicação em Upserts:**
  Se o SharePoint armazena colaboradores em MAIÚSCULAS (`Joao da Silva`) e a extração do OCR ou retorno do LLM vier em Title Case (`Joao da Silva`), a busca `Title eq 'Joao da Silva'` retorna **0 itens**. A condição `length(value) > 0` avalia como `false` e aciona o nó `Criar_Item_Matriz`, gerando linhas duplicadas do colaborador na `Compliance_Matrix`.
- **A Blindagem Canônica com `toUpper(...)`:**
  1. No `$filter` da ação `GetItems`:
     ```powerautomate
     @concat('Title eq ''', toUpper(replace(coalesce(items('Loop')?['colaborador'], ''), '''', '''''')), '''')
     ```
  2. Na ação `Create item`, forçar `item/Title` para maiúsculas:
     ```powerautomate
     "item/Title": "@toUpper(coalesce(items('Loop')?['colaborador'], 'Desconhecido'))"
     ```
  3. Em chaves compostas de planos de ação (`MISSING_DOC|...` e `SEM_INTEGRACAO|...`), blindar tanto na criação quanto na verificação:
     ```powerautomate
     "item/ChaveDocumento": "@concat('MISSING_DOC|', toUpper(items('Loop')?['pessoa']))"
     ```

### 6.7. A Armadilha do Caractere `+` em `CopyFileAsync` do SharePoint (`HTTP 400: The system cannot find the file specified`)
- **Problema:** Quando um arquivo PDF enviado na biblioteca de triagem possui o sinal `+` no nome (ex.: `Maria Souza - 06 - NR-6 EPI Certificado + Conteudo Programatico.pdf`), a ação `Copy file` (`CopyFileAsync` / `Copiar_PDF_Arquivo_Oficial`) falha com `HTTP 400: The system cannot find the file specified` porque a API REST do SharePoint decodifica `+` como espaço (` `) ao resolver `sourceFileId`.
- **Solução Canônica:** Codificar explicitamente o sinal `+` como `%2B` no `sourceFileId` (e sanitizar `+` por `-` ou espaço no nome de destino):
  ```powerautomate
  "sourceFileId": "@replace(triggerOutputs()?['body/{FullPath}'], '+', '%2B')"
  ```

### 6.8. Diferença entre OData de Listas SharePoint (Legado) vs. Dataverse Relacional (`fetchXml`)
- **Em fluxos legados do SharePoint Online (`shared_sharepointonline`):** O conector REST v1 rejeita `substringof(...)`, `contains(...)` e `tolower(...)` com `HTTP 400 Bad Request`; exige `eq` com `toUpper(...)`.
- **Em Agentes Copilot Studio conectados ao Dataverse (`shared_commondataserviceforapps`):**
  - **É ESTRITAMENTE PROIBIDO baixar tabelas inteiras para filtrar em memória.**
  - Toda filtragem deve ser feita **server-side no banco SQL do Dataverse** usando o parâmetro `fetchXml` (`AutomaticTaskInput` na `TaskDialog`) com `<filter type="and"><condition attribute="..." operator="like" value="%VALOR%"/></filter>`, `<attribute name="..."/>` explícito e `top="25"` (ou `top="50"`).

---

## 🤖 7. Arquitetura de Subagentes Especialistas no Copilot Studio (`AgentDialog`)

Para evitar estouro de tokens (`ContextTokenLimitExceeded`) e perda de precisão em inventários e consultas analíticas:
1. **Decomposição por Domínio (100% Dataverse Relacional via `fetchXml`):**
   - Subagente de Portaria (`SubAgent_Records`): Valida aptidão operacional e bloqueios em `corp_employees` (`<entity name="corp_employees">`).
   - Subagente de Treinamentos (`SubAgent_Records`): Localiza certificados, NRs e históricos em `corp_documents` (`<entity name="corp_documents">`) filtrando no servidor com `operator="like"`.
   - Subagente de Vencimentos (`Agente`): Monitora prazos críticos (5, 30, 90 dias) filtrando no servidor (`operator="on-or-before"`, `operator="ne" value="ARQUIVADO"`).
   - Subagente de Planos de Ação (`PlanosAcao`): Gerencia ações abertas e evidências em `corp_actionplans` (`<entity name="corp_actionplans">`).
2. **Proteção da Janela de Contexto:** Cada subagente executa `fetchXml` server-side restrito às colunas de negócio (`<attribute name="..."/>`) e devolve uma tabela Markdown enxuta ao bot mestre (`| ID | Colaborador | Norma | Modulo | Validade | Situacao |`).

---

## 🛠️ 8. Ferramentas, Front-End Code Apps e Scripts de Referência

- **Front-End Power Apps Code Apps (`powerapps-codeapps-dataverse`):** Consultar [SKILL.md](https://learn.microsoft.com/power-automate) para a arquitetura completa da SPA React + TypeScript + Vite publicada via `@microsoft/power-apps-cli` (`App ID: 4b8caf32-1836-407b-a7f9-f5594067b8eb`), prevenção de tela preta em iframe cross-origin, deduplicação temporal por `(colaborador, norma)` e dossiê interativo de Empresas & Funcionários.
- **Proteção de Schema em Fluxos Dataverse (`flow_26_enterprise_master_compliance_orchestrator`):** Sempre aplicar `@take(..., 50)` em campos com restrição de tamanho (ex.: `corp_crmmedico` em `corp_documents`) e usar estritamente os nomes lógicos com prefixo `sst_*` em `corp_employees` (`corp_aso_status`, `corp_aso_validadetexto`, `corp_empresa`, `corp_funcao`, `corp_cpf`, `corp_integracao_status`, `corp_statusoperacional`, `corp_pendenciasativas`).
- Consultar [Dataverse PVA API Reference](https://learn.microsoft.com/power-automate) para templates de scripts Python de criação, configuração `fetchXml` e publicação de agentes (`Opus48`).
- Consultar [Power Automate Flow Patterns](https://learn.microsoft.com/power-automate) para snippets JSON prontos de AI Builder OCR, InvokeAgent_V2, codificação de `+` em `CopyFileAsync`, filtros OData resilientes e aprovações no Teams.
- Consultar [Compliance & operacional Domain Rules](https://learn.microsoft.com/power-automate) para matriz completa das 21 falhas e regras das NRs.

