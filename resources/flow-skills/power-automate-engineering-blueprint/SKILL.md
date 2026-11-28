---
name: power-automate
description: Especialista em arquitetura, engenharia, desenvolvimento defensivo e governança de fluxos Power Automate (Cloud Flows, Desktop Flows, Dataverse Solutions, OData no SharePoint, Integração com Copilot Studio e AI Builder). Use ao criar, refatorar, depurar ou atualizar fluxos programaticamente via Dataverse Web API, otimizar consultas OData, tratar sensibilidade de caixa, implementar upserts resilientes e orquestrar aprovações.
---

# ⚡ Power Automate Engineering & Resilience Blueprint

Guia completo de engenharia, desenvolvimento defensivo, padrões de integração e governança para fluxos de nuvem do **Power Automate** (`Microsoft.ProcessSimple`), cobrindo integração profunda com SharePoint Online, Dataverse Solutions, Copilot Studio e AI Builder.

---

## 📐 1. Princípios de Desenvolvimento Defensivo no Power Automate

### 1.1. A Armadilha de Sensibilidade de Caixa (Case Sensitivity) no SharePoint OData v1
O conector do SharePoint Online (`shared_sharepointonline`) executa consultas OData REST v1 diretamente nas listas do SharePoint.
- **Comportamento Estrito:** Comparações de texto via operador `eq` são **estritamente sensíveis a maiúsculas e minúsculas**.
- **Funções Não Suportadas:** As funções OData `substringof(...)`, `contains(...)` e `tolower(...)` **NÃO são suportadas** em listas padrão do SharePoint via conector do Power Automate. Utilizá-las resulta no erro fatal:
  `HTTP 400 Bad Request: "O campo ou método não tem suporte na consulta de filtro OData."`

> [!CAUTION]
> ### 🚨 O Risco de Duplicação em Operações de Upsert
> Se um fluxo consulta um item para verificar existência (`GetItems` com `$filter: Title eq '<nome>'`) e o nome vem em formato misto/Title Case (ex.: `Joao da Silva`) enquanto a lista armazena em caixa alta (`Joao da Silva`):
> 1. A consulta OData retorna **0 registros** (`value: []`).
> 2. A condição `length(body('GetItems')?['value']) > 0` avalia como `false`.
> 3. O fluxo entra no ramo `else` e executa `Create item`, **gerando um registro duplicado** na base!

#### Regra de Ouro: Normalização Obrigatória com `toUpper(...)`
Sempre que comparar ou gravar campos textuais vindos de inteligência artificial (LLM), OCR ou formulários, envolva a expressão na função `toUpper(...)`:

```powerautomate
// Filtro OData no GetItems:
@concat('Title eq ''', toUpper(replace(coalesce(items('Loop')?['colaborador'], ''), '''', '''''')), '''')

// Criação do item no Create item:
"item/Title": "@toUpper(coalesce(items('Loop')?['colaborador'], 'Desconhecido'))"
```

---

### 1.2. Regra de Escape de Aspas Simples (4 e 6 Aspas)
No mecanismo de expressões do Power Automate:
- **Para fechar uma string literal com aspas simples**, utilize exatamente **4 aspas simples (`''''`)**.
  - O uso de 3 aspas (`'''`) causa erro de compilação: `TemplateValidationError: the string constant is not terminated`.
- **Na função `replace(...)`**, para substituir uma aspa simples por duas aspas simples no OData:
  - 1º argumento (busca de uma aspa): `''''` (4 aspas).
  - 2º argumento (substituição por duas aspas escapadas): `''''''` (6 aspas).
- **Expressão Canônica Validada:**
  ```powerautomate
  @concat('ChaveDocumento eq ''', toUpper(replace(string(outputs('IdRegistro')), '''', '''''')), '''')
  ```

---

### 1.3. Chaves Compostas e Deduplicação (`ChaveDocumento`)
Ao gerar e consultar chaves compostas para deduplicação de ações pendentes (ex.: ausência de documentos):
- **Criação:**
  ```powerautomate
  "item/ChaveDocumento": "@concat('MISSING_DOC|', toUpper(items('Loop')?['pessoa']))"
  "item/IdControleSST": "@concat('MISSING_DOC|', toUpper(items('Loop')?['pessoa']))"
  ```
- **Consulta de Existência:**
  ```powerautomate
  $filter: @concat('StatusAcao eq ''Aberto'' and ChaveDocumento eq ''MISSING_DOC|', toUpper(replace(coalesce(items('Loop')?['pessoa'], ''), '''', '''''')), '''')
  ```

---

### 1.4. Proteção contra o Limite de 255 Caracteres do SharePoint
Colunas de Texto de Linha Única no SharePoint rejeitam strings superiores a 255 caracteres com erro `HTTP 400 Bad Request`.
- **Mitigação Defensiva:**
  ```powerautomate
  @if(
    greater(length(coalesce(triggerOutputs()?['body/{Link}'], '')), 255),
    concat('https://<tenant>.sharepoint.com/teams/<site>/<lista>/Forms/DispForm.aspx?ID=', string(triggerOutputs()?['body/ID'])),
    triggerOutputs()?['body/{Link}']
  )
  ```

---

### 1.5. Carga Útil Mínima no SharePoint (`PatchItem`) & Campos Choice
Ao atualizar itens existentes (`PatchItem` / `Update item`):
- **O Perigo dos Campos Choice:**
  - `GetItems` retorna escolhas como objetos complexos (`{"Value": "Opcao", "Id": 0}`).
  - Atualizar mapeando o objeto inteiro gera serialização dupla: `{"Value": "{\"Value\": ...}"}`, estourando erro `HTTP 400: Valor inválido para opção`.
- **Princípio da Carga Mínima:**
  - O `Update item` do SharePoint aceita payloads parciais.
  - Atualize **apenas** as colunas estritamente necessárias (`dataset`, `table`, `id`, `item/Title` e o campo alterado), nunca remapeie as 40+ colunas da lista.

---

### 1.6. Codificação do Caractere `+` em `CopyFileAsync` do SharePoint (`HTTP 400: The system cannot find the file specified`)
Quando arquivos enviados ao SharePoint contêm o sinal de adição `+` no nome (ex.: `Maria Souza - 06 - NR-6 EPI Certificado + Conteudo Programatico.pdf`), a ação `Copy file` (`CopyFileAsync`) falha com `HTTP 400: The system cannot find the file specified`, pois o endpoint REST do SharePoint decodifica `+` como espaço em branco ao resolver `sourceFileId`.
- **Regra Defensiva Obrigatória:**
  1. No parâmetro `sourceFileId` da ação `CopyFileAsync`, substituir `+` por `%2B`:
     ```powerautomate
     "sourceFileId": "@replace(triggerOutputs()?['body/{FullPath}'], '+', '%2B')"
     ```
  2. Ao mover/renomear para a biblioteca oficial, sanitizar `+` no nome de destino para evitar problemas futuros em URLs.

---

## 🤖 2. Orquestração e Integração com Copilot Studio & Dataverse Relacional

```mermaid
flowchart TD
    A[📄 Entrada: PDF / Formulário] --> B[👁️ AI Builder OCR / Text Recognition]
    B --> C[📝 Compactação do Payload<br/>Select / Compose]
    C --> D[🤖 Subagente Copilot Studio Opus 4.8<br/>InvokeAgent_V2]
    D --> E{Avaliação da Resposta}
    E -->|JSON Estruturado| F[⚙️ Processamento em Loops]
    E -->|Falta Evidência / Inapto| G[🚨 Bloqueio / Plano de Ação]
    F --> H[💾 Upsert Relacional no Dataverse<br/>ListRecordsWithOrganization + fetchXml]
```

### 2.1. Filtragem Server-Side no Dataverse (`fetchXml`) e Prevenção de `ContextTokenLimitExceeded`
Quando um agente ou subagente do Copilot Studio consulta tabelas relacionais do Dataverse (`corp_employees`, `corp_documents`, `corp_actionplans`):
1. **A Armadilha dos Parâmetros Opcionais Ocultos em `TaskDialog`:**
   - No Copilot Studio (`componenttype: 9` — `TaskDialog`), parâmetros opcionais do conector (`required: false` no Swagger) que não estejam declarados explicitamente na lista `inputs:` como `AutomaticTaskInput` **são invisíveis para o LLM**. Sem isso, o LLM baixa a tabela inteira com mais de 35 colunas de metadados por linha e estoura `ContextTokenLimitExceeded`.
2. **A Restrição do Compilador `PvaPublish` (`InvalidPropertyPath` para `$`):**
   - O compilador `PvaPublish` rejeita qualquer `propertyName` iniciado por `$` (`$filter`, `$select`, `$top`, `$orderby`) com `ErrorCode: InvalidPropertyPath`.
3. **A Solução Canônica — `propertyName: fetchXml` (`AutomaticTaskInput`):**
   - Declarar `propertyName: fetchXml` (`shouldPromptUser: false`) na ação `ListRecordsWithOrganization`.
   - O `fetchXml` compila sem erros e força o **SQL do Dataverse a executar no servidor**:
     - Filtro `WHERE` (`<filter type="and"><condition attribute="corp_nomefuncionario" operator="like" value="%JOAO%"/></filter>`)
     - Projeção de colunas `SELECT` (`<attribute name="corp_titulo"/>...`)
     - Limite `TOP` (`<fetch top="25">`)
     - Agregação SQL (`<fetch aggregate="true">`)
4. **Roteamento Cross-Environment (`organization` explícito):**
   - Quando o bot reside no ambiente `Default` (`org-enterprise`) e as tabelas Compliance residem no ambiente `GOVERNANCA_corp_RELACIONAL` (`https://org-enterprise.crm.dynamics.com`), todas as ações devem usar `ListRecordsWithOrganization` / `GetItemWithOrganization` / `CreateRecordWithOrganization` / `UpdateRecordWithOrganization` com `ManualTaskInput` `organization: https://org-enterprise.crm.dynamics.com` (evitando `HTTP 404 Resource not found for the segment`).
   - Atenção à diferença de nomenclatura: `entityName` no `ManualTaskInput` usa o plural (`corp_employees`, `corp_documents`, `corp_actionplans`), enquanto `<entity name="...">` dentro do `fetchXml` usa o nome lógico singular (`corp_employees`, `corp_documents`, `corp_actionplans`).

### 2.2. Invocação do Agente via `InvokeAgent_V2`
```json
"Executar_Agente_SST": {
  "type": "OpenApiConnection",
  "inputs": {
    "parameters": {
      "body/prompt": "@{outputs('Compor_Texto_Extraido')}",
      "body/agentId": "new_EnterpriseAssistantAgent"
    },
    "host": {
      "apiId": "/providers/Microsoft.PowerApps/apis/shared_agentnode",
      "connectionName": "shared_agentnode",
      "operationId": "InvokeAgent_V2"
    }
  }
}
```

### 2.3. Blindagem de Schema em Fluxos Cross-Environment (`flow_26_enterprise_master_compliance_orchestrator` $\to$ Dataverse)
Quando fluxos do Power Automate (`CreateRecordWithOrganization` / `UpdateRecordWithOrganization`) gravam resultados extraídos por IA nas tabelas relacionais do Dataverse:
1. **Truncamento Defensivo contra `MaxLength Exceeded` (`@take(..., 50)`):**
   - Colunas textuais curtas do Dataverse (como `corp_crmmedico` em `corp_documents`, cujo `maxLength` é `50`) falham com `HTTP 400 Bad Request` se o LLM retornar nome do médico + CRM + observações.
   - **Regra Obrigatória:** Envolver sempre campos textuais extraídos por IA com `@take(coalesce(..., ''), 50)` (ou o limite exato da coluna).
2. **Mapeamento Estrito de Prefixos Publicadores (`sst_*`) na Matriz (`corp_employees`):**
   - Diferente das listas legadas do SharePoint (`ASO_Status`, `Empresa`, `Funcao`, `CPF`, `Integracao_Status`), o conector Dataverse rejeita propriedades sem o prefixo lógico da tabela (`HTTP 400: Invalid property 'ASO_Status'`).
   - Utilize estritamente os nomes lógicos do schema Dataverse:
     - `item/corp_aso_status`, `item/corp_aso_validadetexto`, `item/corp_empresa`, `item/corp_funcao`, `item/corp_cpf`, `item/corp_integracao_status`, `item/corp_statusoperacional`, `item/corp_pendenciasativas`.
3. **Visualização em Power Apps Code Apps:**
   - Para construção e deploy da interface visual conectada a essas tabelas, consulte a skill **`powerapps-codeapps-dataverse`**.

---

## 🛠️ 3. Atualização Programática de Fluxos via Dataverse Web API

Quando o editor Maker não puder ser usado ou for necessária alteração em lote com alta precisão:

### 3.1. Procedimento Seguro de Atualização de Fluxos
1. **Obter Token do Azure CLI:**
   ```bash
   az account get-access-token --resource https://<org>.crm.dynamics.com --query accessToken -o tsv
   ```
2. **Fazer Backup Obrigatório do `clientdata` Atual:**
   ```http
   GET https://<org>.crm.dynamics.com/api/data/v9.2/workflows(<GUID>)?$select=name,clientdata,statecode,statuscode
   ```
3. **Modificar o JSON do `clientdata` em Memória:**
   - Atualizar a definição das ações em `properties.definition.actions`.
4. **Executar o PATCH:**
   ```http
   PATCH https://<org>.crm.dynamics.com/api/data/v9.2/workflows(<GUID>)
   Content-Type: application/json
   If-Match: *

   {
     "clientdata": "<JSON_ESCAPADO>"
   }
   ```
   > [!NOTE]
   > Em fluxos modernos de nuvem (`category: 5`), o Dataverse aceita o PATCH direto retornando `HTTP 204 No Content` mantendo o fluxo ativo (`statecode: 1, statuscode: 2`).

### 3.2. Script Python Utilitário para Patch Seguro
Consulte o script de referência em [patch_workflow.py](https://learn.microsoft.com/power-automate).

---

## 👥 4. Webhooks de Aprovação e Gestão de Execuções Suspensas

Em fluxos com conferência humana no Teams (`OpenApiConnectionWebhook`):
- O fluxo entra em estado `Waiting` aguardando aprovação.
- É possível desbloquear ou testar o fluxo enviando a resposta via API:
  ```bash
  curl -X POST "https://{env-id}.{region}.api.bap.microsoft.com/providers/Microsoft.ProcessSimple/environments/{env-id}/approvals/{approval-id}/approvalResponses?api-version=2016-11-01" \
    -H "Authorization: Bearer {token}" \
    -H "Content-Type: application/json" \
    -d '{
      "properties": {
        "response": "Approve",
        "comments": "Aprovado via automação de teste"
      }
    }'
  ```

---

## 📌 5. Checklist de Verificação para Novos Fluxos e Agentes

- [ ] Ações `CopyFileAsync` do SharePoint codificam o caractere `+` como `%2B` em `sourceFileId` (`replace(..., '+', '%2B')`)?
- [ ] Todas as ações `ListRecordsWithOrganization` do Dataverse em `TaskDialog` expõem `propertyName: fetchXml` (`AutomaticTaskInput`, `shouldPromptUser: false`) para filtragem e projeção server-side?
- [ ] Nenhum `TaskDialog` utiliza `propertyName` iniciado com `$` (`$filter`, `$select`, `$top`) que falha na compilação `PvaPublish` (`InvalidPropertyPath`)?
- [ ] Em cenários Cross-Environment, todas as ações Dataverse usam operações `*WithOrganization` apontando para o ambiente correto (`https://org-enterprise.crm.dynamics.com`) em vez de `default.cds`?
- [ ] As `connectionreferences` do agente existem no ambiente do bot e estão associadas via `bots(<botid>)/bot_connectionreference/$ref`?
- [ ] Todas as consultas OData em listas SharePoint legadas utilizam `toUpper(...)` e evitam `substringof(...)` / `tolower(...)`?
- [ ] O escape de aspas simples nas expressões utiliza 4 aspas no final e 6 aspas no `replace`?
- [ ] Colunas de links e URLs possuem fallback condicional para o limite de 255 caracteres?
- [ ] O nó de atualização (`PatchItem`) utiliza carga mínima e não sobrescreve colunas Choice com objetos inteiros?
- [ ] Em auditorias ou notificações, registros de colaboradores arquivados são explicitamente descartados no filtro server-side (`operator="ne" value="ARQUIVADO"`)?
- [ ] Fluxos de teste temporários foram desligados (`statecode: 0`) após a validação?
