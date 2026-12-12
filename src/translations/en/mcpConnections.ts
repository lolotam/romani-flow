// MCP connections
export const mcpConnections = {
  title: 'MCP connections',
  description: 'Link an assistant to Romani, and read what the server recorded about the links that already exist.',
  loading: 'Loading the MCP connections…',
  retry: 'Try again',
  refresh: 'Refresh',
  unknown: 'Unknown',
  stillGranted: 'Still granted',
  previous: 'Previous',
  next: 'Next',
  page: 'Page {page}',
  disabledTitle: 'The MCP service is switched off',
  disabledDescription: 'The connector is disabled for this deployment, so no assistant can reach Romani. The links that existed before are kept and are shown below.',
  serverSection: 'Server address',
  serverDescription: 'This is the address of the connector. Paste it into the assistant, choose the registration mode that is listed, then review and approve the permissions in Romani.',
  serverUrl: 'the server address',
  copyUrl: 'Copy the server address',
  advancedTitle: 'Public details',
  hostsSection: 'Linking an assistant',
  hostsUnavailable: 'This deployment supports no assistant yet.',
  hosts: {
    claude: {
      guide: 'Open the connectors of the assistant, add a custom web connector, paste the full address and choose OAuth. Use the registration mode that is listed, then review and approve the permissions in Romani.',
    },
    chatgpt: {
      guide: 'In the plugins of the assistant, add a custom MCP server. Enter Romani and the full address, choose OAuth and the registration mode that is listed, then create the plugin, connect it and review the permissions.',
    },
    generic: {
      guide: 'Add the connector of the assistant with the full address, choose OAuth and the registration mode that is listed, then review and approve the permissions in Romani.',
    },
  },
  modeLabel: 'Registration',
  modes: {
    manual: 'Enrolled by hand with the public details below',
    dcr: 'The assistant registers itself while it is set up',
  },
  manualDetails: 'Public details of the manual registration',
  scopesTitle: 'Permissions that may be requested',
  scopes: {
    documents: {
      read: 'Read the documents of the workspace',
      write: 'Create and change the documents of the workspace',
    },
    settings: {
      read: 'Read the reminder and email settings of the workspace',
      write: 'Change the reminder and email settings of the workspace',
    },
    whatsapp: {
      read: 'Read the WhatsApp recipients of the workspace',
      write: 'Change the WhatsApp recipients of the workspace',
      confirmation: 'Prepare WhatsApp messages that a human confirms before they are sent',
    },
  },
  revokeTitle: 'Revoke the links',
  revokeDescription: 'The page that revokes the links revokes every link of this account at once. It never revokes the links of another member of the workspace.',
  revokeLink: 'Open the revocation page',
  historyTitle: 'History of the links',
  historyMeaning: 'A grant does not show whether the assistant is online right now. Some tool uses are not recorded.',
  historyEmpty: 'No assistant is linked to this workspace yet.',
  columns: {
    client: 'Registered client',
    account: 'Account',
    granted: 'Granted on',
    revoked: 'Revoked on',
    lastUse: 'Last recorded tool use',
  },
  clients: {
    claude: 'Claude',
    chatgpt: 'ChatGPT',
    generic: 'Assistant',
  },
  accountUnavailable: 'Unavailable account',
  errors: {
    loadFailed: 'The MCP connections could not be read.',
  },
  toasts: {
    copied: 'Copied',
    copyFailed: 'The address could not be copied',
    copyFallback: 'The address is selected. Copy it by hand.',
  },
  fields: {
    issuer: 'Issuer',
    authorizationEndpoint: 'Authorization endpoint',
    tokenEndpoint: 'Token endpoint',
    resourceMetadataUrl: 'Metadata of the protected resource',
    authorizationServerMetadataUrl: 'Metadata of the authorization server',
  },
};
