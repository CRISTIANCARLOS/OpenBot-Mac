export interface UserPowerPlatformConnection {
  connectorId: string;
  connectionName: string;
  displayName: string;
  status: "Connected" | "Error" | "Missing";
  accountEmail?: string;
}

export interface ConnectionResolutionResult {
  allConnected: boolean;
  resolvedReferences: Record<
    string,
    {
      connectionName: string;
      source: "Embedded";
      id: string;
      status: "Connected" | "Missing";
    }
  >;
  missingConnectors: Array<{
    connectorId: string;
    friendlyName: string;
    oneClickConsentUrl: string;
  }>;
}

const CONNECTOR_FRIENDLY_NAMES: Record<string, string> = {
  shared_office365: "Office 365 Outlook (E-mail)",
  shared_teams: "Microsoft Teams (Avisos e Adaptive Cards)",
  shared_planner: "Microsoft Planner (Tarefas e Planos)",
  shared_sharepointonline: "SharePoint Online (Listas e Bibliotecas)",
  shared_commondataserviceforapps: "Microsoft Dataverse (Tabelas Corporativas)",
  shared_agentnode: "Microsoft Copilot Studio (Agentes de IA)",
  shared_approvals: "Microsoft Approvals (Aprovações)"
};

/**
 * Resolve e vincula automaticamente os IDs reais das conexões da conta do usuário logado
 * (ex: `shared-office365-9f8a7b...`) aos conectores exigidos pelo fluxo.
 * Caso falte algum conector no ambiente, gera o link direto de ativação em 1 clique.
 */
export function resolveUserConnectionsForFlow(
  requiredConnectorIds: string[],
  availableUserConnections: UserPowerPlatformConnection[],
  environmentId = "default-env"
): ConnectionResolutionResult {
  const resolvedReferences: ConnectionResolutionResult["resolvedReferences"] = {};
  const missingConnectors: ConnectionResolutionResult["missingConnectors"] = [];

  for (const connectorId of requiredConnectorIds) {
    if (connectorId.startsWith("builtin_")) {
      continue;
    }

    const match = availableUserConnections.find(
      (c) =>
        c.connectorId.toLowerCase() === connectorId.toLowerCase() &&
        c.status === "Connected"
    );

    if (match) {
      resolvedReferences[connectorId] = {
        connectionName: match.connectionName,
        source: "Embedded",
        id: `/providers/Microsoft.PowerApps/apis/${connectorId}`,
        status: "Connected"
      };
    } else {
      const friendlyName =
        CONNECTOR_FRIENDLY_NAMES[connectorId] || connectorId;
      resolvedReferences[connectorId] = {
        connectionName: connectorId,
        source: "Embedded",
        id: `/providers/Microsoft.PowerApps/apis/${connectorId}`,
        status: "Missing"
      };
      missingConnectors.push({
        connectorId,
        friendlyName,
        oneClickConsentUrl: `https://make.powerautomate.com/environments/${environmentId}/connections?apiName=${connectorId}`
      });
    }
  }

  return {
    allConnected: missingConnectors.length === 0,
    resolvedReferences,
    missingConnectors
  };
}
