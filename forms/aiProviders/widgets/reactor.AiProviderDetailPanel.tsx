import Reactory from '@reactorynet/reactory-core';

/**
 * reactor.AiProviderDetailPanel@1.0.0
 *
 * Expanded-row detail panel for the AI Providers grid, wired via
 * `ui:options.componentMap.DetailsPanel` and `detailPanelPropsMap`
 * ({ 'props.rowData': 'provider' }).
 *
 * Tabs: Overview (reactor.AiProviderOverview), Models
 * (reactor.AiProviderModelsPanel) and Status (reactor.AiProviderStatusPanel).
 * Header actions: Test Connection, Disable / Enable (stops everyone from using the
 * provider), Edit (opens the modal editor via the workflow) and Delete.
 *
 * Editing uses the modal pattern (FullScreenModal + ReactoryForm) hosted by
 * reactor.AiProvidersToolbar@1.0.0 - the panel raises
 * `reactor.AiProviderEditRequested` rather than rendering its own form.
 */

interface AiProviderDetailPanelProps {
  reactory: Reactory.Client.IReactoryApi;
  provider?: any;
  rowData?: any;
  useCase?: string;
}

interface DetailPanelDependencies {
  React: Reactory.React;
  Material: Reactory.Client.Web.IMaterialModule;
  AiProviderOverview: any;
  AiProviderModelsPanel: any;
  AiProviderStatusPanel: any;
  ProviderConfigDialog: any;
}

/** Remembers the selected tab per provider for the session so a grid refresh
 * (which remounts the panel) does not reset the user back to the first tab. */
const lastActiveTabByProvider: { [providerId: string]: number } = {};

const AiProviderDetailPanel = (props: AiProviderDetailPanelProps) => {
  const { reactory, provider: initialProvider, rowData, useCase = 'grid' } = props;
  const providerSeed = initialProvider || rowData;

  const { React, Material, AiProviderOverview, AiProviderModelsPanel, AiProviderStatusPanel, ProviderConfigDialog } =
    reactory.getComponents<DetailPanelDependencies>([
      'react.React',
      'material-ui.Material',
      'reactor.AiProviderOverview',
      'reactor.AiProviderModelsPanel',
      'reactor.AiProviderStatusPanel',
      // From the client (components/index.tsx); also used by the chat.
      'reactor.ProviderConfigDialog',
    ]);

  const [provider, setProvider] = React.useState<any>(providerSeed);
  const [refreshToken, setRefreshToken] = React.useState<number>(0);

  // Follow the row's content, not just its id. When the grid re-fetches after a
  // save it passes a new row for the same provider; keying on the id alone kept
  // the panel - and the editor opened from it - on the values from before the
  // edit. Keyed on content, not reference, so a re-render that hands over an
  // equal copy of the old row cannot undo the saved values merged in below.
  const seedKey = React.useMemo(() => {
    try {
      return JSON.stringify(providerSeed ?? null);
    } catch {
      return `${providerSeed?.id ?? ''}`;
    }
  }, [providerSeed]);
  React.useEffect(() => {
    setProvider(providerSeed);
  }, [seedKey]);

  React.useEffect(() => {
    const handleProviderChanged = (event: any) => {
      if (event && event.providerId && providerSeed?.id && event.providerId !== providerSeed.id) return;
      if (event && event.provider) {
        setProvider((previous: any) => ({ ...previous, ...event.provider }));
      }
      setRefreshToken((token) => token + 1);
    };
    reactory.on('reactor.AiProviderChanged', handleProviderChanged);
    return () => {
      reactory.off('reactor.AiProviderChanged', handleProviderChanged);
    };
  }, [providerSeed?.id, reactory]);

  if (!provider) return <div>No provider data available</div>;

  const { Box, Tabs, Tab, Typography, Icon, Button, Badge, Divider } = Material.MaterialCore;

  const workflow: any = reactory.getComponent('reactor.AiProviderWorkflow@1.0.0');

  const [activeTab, setActiveTab] = React.useState<number>(
    () => lastActiveTabByProvider[provider.id] ?? 0
  );

  const handleTabChange = (_event: any, newValue: number) => {
    lastActiveTabByProvider[provider.id] = newValue;
    setActiveTab(newValue);
  };

  const handleEdit = () => {
    if (workflow?.editProvider) workflow.editProvider({ provider });
  };

  const handleTest = () => {
    if (workflow?.testConnection) workflow.testConnection({ provider });
  };

  const [toggling, setToggling] = React.useState<boolean>(false);

  // App-wide key (partner.auth_config), for API-key providers. The dialog never sees a
  // stored secret: only the names of stored secrets and a masked hint.
  const isApiKeyProvider = (provider.authMethod ?? 'API_KEY') === 'API_KEY';
  const [appKeyOpen, setAppKeyOpen] = React.useState<boolean>(false);
  const [appAuth, setAppAuth] = React.useState<any>(undefined);

  const loadAppAuth = React.useCallback(async () => {
    if (!workflow?.getAppAuth || !isApiKeyProvider) return;
    setAppAuth(await workflow.getAppAuth({ providerId: provider.id }));
  }, [provider.id, isApiKeyProvider]);

  React.useEffect(() => {
    void loadAppAuth();
  }, [loadAppAuth, refreshToken]);

  const handleOpenAppKey = () => {
    setAppKeyOpen(true);
    void loadAppAuth();
  };

  const handleSaveAppKey = async (providerId: string, credentials: Record<string, string>) => {
    await workflow.saveAppAuth({ providerId, credentials });
    await loadAppAuth();
  };

  const handleRemoveAppKey = async (providerId: string) => {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`Remove the app key for "${provider.name || provider.id}"? Users without a key of their own then use the server's environment variables, if any.`)) {
      return;
    }
    await workflow.removeAppAuth({ providerId });
    await loadAppAuth();
  };

  const handleToggleEnabled = async () => {
    if (!workflow?.setEnabled) return;
    const turnOff = provider.isEnabled !== false;
    // Turning a provider off stops every chat that uses it, so it asks first.
    if (
      turnOff &&
      // eslint-disable-next-line no-alert
      !window.confirm(
        `Turn off "${provider.name || provider.id}"? Nobody will be able to use it, including in existing chats, until it is turned on again.`
      )
    ) {
      return;
    }
    setToggling(true);
    try {
      await workflow.setEnabled({ provider, isEnabled: !turnOff });
    } finally {
      setToggling(false);
    }
  };

  const handleDelete = () => {
    // eslint-disable-next-line no-alert
    if (workflow?.delete && window.confirm(`Delete provider "${provider.name || provider.id}"?`)) {
      workflow.delete({ provider });
    }
  };

  const models = Array.isArray(provider.models) ? provider.models : [];
  const isEnabled = provider.isEnabled !== false;

  const tabs = [
    { id: 'overview', label: 'Overview', icon: 'info', badge: 0, Component: AiProviderOverview },
    { id: 'models', label: 'Models', icon: 'memory', badge: models.length, Component: AiProviderModelsPanel },
    { id: 'status', label: 'Status', icon: 'monitor_heart', badge: 0, Component: AiProviderStatusPanel },
  ];

  const ActiveTab = tabs[activeTab]?.Component;

  return (
    <Box sx={{ width: '100%', bgcolor: 'background.paper' }}>
      {/* Header */}
      <Box
        sx={{
          p: 2,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
          borderBottom: 1,
          borderColor: 'divider',
          flexWrap: 'wrap',
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
          <Typography variant="h6" sx={{ fontWeight: 600 }}>
            {provider.name || provider.id}
          </Typography>
          <Typography variant="caption" sx={{ fontFamily: 'monospace', color: 'text.secondary' }}>
            ({provider.id})
          </Typography>
          <Typography
            variant="caption"
            sx={{
              fontWeight: 600,
              color: isEnabled ? 'success.main' : 'text.disabled',
            }}
          >
            {isEnabled ? 'Enabled' : 'Disabled'}
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Button size="small" startIcon={<Icon>network_check</Icon>} onClick={handleTest}>
            Test
          </Button>
          {isApiKeyProvider && ProviderConfigDialog && workflow?.saveAppAuth && (
            <Button
              size="small"
              startIcon={<Icon>{appAuth?.configured ? 'key' : 'key_off'}</Icon>}
              onClick={handleOpenAppKey}
              title={
                appAuth?.configured
                  ? `App key set${appAuth?.maskedKeyHint ? ` (${appAuth.maskedKeyHint})` : ''}`
                  : 'No app key: users need their own key or the server environment'
              }
            >
              {appAuth?.configured ? 'App key' : 'Set app key'}
            </Button>
          )}
          <Button
            size="small"
            startIcon={<Icon>{isEnabled ? 'block' : 'check_circle'}</Icon>}
            onClick={handleToggleEnabled}
            disabled={toggling}
          >
            {isEnabled ? 'Disable' : 'Enable'}
          </Button>
          <Button size="small" variant="contained" startIcon={<Icon>edit</Icon>} onClick={handleEdit}>
            Edit
          </Button>
          <Button size="small" color="error" startIcon={<Icon>delete</Icon>} onClick={handleDelete}>
            Delete
          </Button>
        </Box>
      </Box>

      {/* Tabs */}
      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs value={activeTab} onChange={handleTabChange} variant="scrollable" scrollButtons="auto">
          {tabs.map((tab) => (
            <Tab
              key={tab.id}
              icon={
                tab.badge > 0 ? (
                  <Badge badgeContent={tab.badge} color="primary">
                    <Icon>{tab.icon}</Icon>
                  </Badge>
                ) : (
                  <Icon>{tab.icon}</Icon>
                )
              }
              label={tab.label}
              iconPosition="start"
              sx={{ minHeight: 56, textTransform: 'none', fontSize: '0.875rem' }}
            />
          ))}
        </Tabs>
      </Box>

      {/* Active tab */}
      <Box sx={{ p: 0 }}>
        {ActiveTab ? (
          <ActiveTab key={`${provider.id}:${refreshToken}`} provider={provider} reactory={reactory} useCase={useCase} />
        ) : (
          <Box sx={{ p: 2 }}>
            <Typography variant="body2" color="textSecondary">
              This section is unavailable.
            </Typography>
          </Box>
        )}
      </Box>
      <Divider />
      {ProviderConfigDialog && (
        <ProviderConfigDialog
          open={appKeyOpen}
          mode="app"
          provider={provider}
          authStatus={appAuth ?? undefined}
          onClose={() => setAppKeyOpen(false)}
          onSaveApp={handleSaveAppKey}
          onRemoveApp={handleRemoveAppKey}
          onTest={
            workflow?.testConnection
              ? async (providerId: string, testModelId?: string) =>
                  (await workflow.testConnection({ provider: { ...provider, id: providerId }, testModelId })) ?? {
                    success: false,
                    latencyMs: 0,
                    message: 'Test failed',
                  }
              : undefined
          }
          Material={Material}
          reactory={reactory}
        />
      )}
    </Box>
  );
};

const Definition: any = {
  name: 'AiProviderDetailPanel',
  nameSpace: 'reactor',
  version: '1.0.0',
  component: AiProviderDetailPanel,
  roles: ['USER'],
};

//@ts-ignore
if (window?.reactory?.api) {
  //@ts-ignore
  window.reactory.api.registerComponent(
    Definition.nameSpace,
    Definition.name,
    Definition.version,
    AiProviderDetailPanel,
    ['AI Provider'],
    Definition.roles,
    true,
    [],
    'widget'
  );
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', {
    componentFqn: `${Definition.nameSpace}.${Definition.name}@${Definition.version}`,
    component: AiProviderDetailPanel,
  });
}

export default AiProviderDetailPanel;
