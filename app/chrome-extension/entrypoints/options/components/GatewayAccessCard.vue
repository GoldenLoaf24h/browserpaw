<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import GatewayDevice from './GatewayDevice.vue';
import SettingsSelect from './SettingsSelect.vue';
import {
  GATEWAY_PERMISSION_SCOPES,
  type GatewayClientView,
  type GatewayPermissionScope,
  type GatewayTailscaleMode,
} from 'chrome-mcp-shared';
import { useOptionsCenterContext } from '../composables/useOptionsCenter';

const props = withDefaults(defineProps<{ mode?: 'card' | 'panel' }>(), {
  mode: 'card',
});

const {
  t,
  gatewayStatus,
  gatewayBusy,
  gatewayError,
  latestGatewayToken,
  copiedCommand,
  overviewCanvas,
  overviewOffline: isOffline,
  overviewPanel,
  copyCliCommand,
  copyText,
  configureGatewayAccess,
  configureGatewayTailscale,
  marketplace,
  workflows,
  readySearchSourceCount,
  pluginDisplayName,
  createGatewayClient,
  updateGatewayClient,
  revokeGatewayClient,
  dismissGatewayToken,
  openOverviewPanel,
} = useOptionsCenterContext();

const selectedId = ref('');
const selectedClient = computed(() =>
  gatewayStatus.value?.clients.find((item) => item.id === selectedId.value && !item.revokedAt),
);
const newClientName = ref('');
const newClientScopes = ref<GatewayPermissionScope[]>([]);
const limits = ref({ domains: '', profile: '', tasks: '', workflows: '' });
const confirmRevoke = ref(false);
const dirty = ref(false);
const isClosed = computed(() => gatewayStatus.value?.externalEnabled === false);
const tailscaleStatus = computed(() => gatewayStatus.value?.tailscale);
const tailscaleMode = ref<GatewayTailscaleMode>('disabled');
const tailscaleServePort = ref('');
const tailscaleDirty = ref(false);
watch(
  () => [
    tailscaleStatus.value?.mode,
    tailscaleStatus.value?.serveHttpsUrl,
    gatewayStatus.value?.port,
  ],
  () => {
    if (tailscaleDirty.value) return;
    tailscaleMode.value = tailscaleStatus.value?.mode ?? 'disabled';
    let detectedPort = '';
    if (tailscaleStatus.value?.serveHttpsUrl) {
      try {
        const parsed = new URL(tailscaleStatus.value.serveHttpsUrl);
        detectedPort = parsed.port || '443';
      } catch {
        detectedPort = '';
      }
    }
    tailscaleServePort.value = detectedPort || String(gatewayStatus.value?.port || 12307);
  },
  { immediate: true },
);
const tailscaleModeOptions = computed(
  () =>
    [
      { value: 'disabled', label: t('gatewayTailscaleDisabled') },
      { value: 'serve', label: t('gatewayTailscaleServe') },
      { value: 'tailnet_ip', label: t('gatewayTailscaleIp') },
    ] as const,
);
const tailscaleBadgeState = computed<'online' | 'offline'>(() =>
  tailscaleStatus.value?.cliAvailable && tailscaleStatus.value?.connected ? 'online' : 'offline',
);
const tailscaleBadgeText = computed(() => {
  if (!tailscaleStatus.value?.cliAvailable) return t('gatewayTailscaleCliMissing');
  return tailscaleStatus.value.connected
    ? t('gatewayTailscaleOnline')
    : t('gatewayTailscaleOffline');
});
const tailscaleIdentity = computed(() =>
  [tailscaleStatus.value?.dnsName, tailscaleStatus.value?.tailscaleIp].filter(Boolean).join(' · '),
);
const tailscaleRemoteApiUrl = computed(() =>
  isLive.value && tailscaleStatus.value?.enabled
    ? tailscaleStatus.value.remoteApiBaseUrl || ''
    : '',
);
const tailscaleRemoteMcpUrl = computed(() =>
  isLive.value && tailscaleStatus.value?.enabled
    ? tailscaleStatus.value.remoteMcpEndpointUrl || ''
    : '',
);
const tailscaleSetupCmd = computed(() =>
  tailscaleStatus.value?.enabled ? tailscaleStatus.value.firewallHint || '' : '',
);
function updateTailscaleMode(mode: GatewayTailscaleMode) {
  tailscaleMode.value = mode;
  tailscaleDirty.value = true;
}
function updateTailscalePort(value: string) {
  tailscaleServePort.value = value;
  tailscaleDirty.value = true;
}
const invalidServePort = computed(() => {
  const port = Number(tailscaleServePort.value);
  return tailscaleMode.value === 'serve' && (!Number.isInteger(port) || port < 1 || port > 65535);
});
async function applyTailscaleConfig() {
  if (invalidServePort.value) return;
  const servePort = tailscaleMode.value === 'serve' ? Number(tailscaleServePort.value) : undefined;
  const ok = await configureGatewayTailscale(tailscaleMode.value, servePort);
  if (ok) tailscaleDirty.value = false;
}
const currentProfile = computed(() => gatewayStatus.value?.currentProfileScope);
const splitList = (value: string) => [...new Set(value.split(/[,，\s]+/).filter(Boolean))];
const restrictions = computed(() => ({
  allowedDomains: splitList(limits.value.domains),
  allowedProfileScopes: splitList(limits.value.profile),
  allowedTaskIds: splitList(limits.value.tasks),
  allowedWorkflowIds: splitList(limits.value.workflows),
}));
const restrictionCount = computed(
  () => Object.values(restrictions.value).filter((list) => list.length > 0).length,
);
const hasRestrictions = computed(() => restrictionCount.value > 0);
function selectClient(client?: GatewayClientView) {
  selectedId.value = client?.id ?? '';
  newClientName.value = client?.name ?? '';
  newClientScopes.value = client ? [...client.scopes] : ['search', 'webfetch'];
  limits.value = {
    domains: client?.allowedDomains?.join(', ') ?? '',
    profile: client?.allowedProfileScopes?.join(', ') ?? '',
    tasks: client?.allowedTaskIds?.join(', ') ?? '',
    workflows: client?.allowedWorkflowIds?.join(', ') ?? '',
  };
  confirmRevoke.value = false;
  dirty.value = false;
  gatewayError.value = '';
}
const grants = computed(() => {
  const { allowedDomains, allowedProfileScopes, allowedWorkflowIds } = restrictions.value;
  const allowed = (domain: string) =>
    allowedDomains.length === 0 ||
    allowedDomains.some((raw) => {
      const host = raw.toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
      return domain === host || domain.endsWith('.' + host);
    });
  if (!isLive.value)
    return [
      { id: 'offline', text: isClosed.value ? t('gatewayNoExternal') : t('gatewayBadgeOffline') },
    ];
  if (
    allowedProfileScopes.length &&
    (!currentProfile.value || !allowedProfileScopes.includes(currentProfile.value))
  )
    return [{ id: 'profile', text: t('gatewayOtherProfile') }];
  function describeScope(scope: GatewayPermissionScope) {
    if (scope === 'search' && !readySearchSourceCount.value) return t('gatewaySearchUnavailable');
    if (scope === 'plugins') {
      const sites = (marketplace.value?.plugins ?? []).filter(
        (item) => item.active && item.domains.length && item.domains.every(allowed),
      );
      return sites.length
        ? [...new Set(sites.map(pluginDisplayName))].join(' · ') +
            (sites.some((item) => item.loginRequired) ? ' · ' + t('gatewayLoginHint') : '')
        : t('gatewaySitesUnavailable');
    }
    if (scope === 'workflows') {
      const items = workflows.value.filter(
        (item) =>
          (!allowedWorkflowIds.length || allowedWorkflowIds.includes(item.id)) &&
          item.steps.every((step) => !step.site || allowed(step.site)),
      );
      return items.length
        ? items.map((item) => item.name).join(' · ')
        : t('gatewayWorkUnavailable');
    }
    return scopeLabel(scope);
  }
  return newClientScopes.value.map((scope) => ({ id: scope, text: describeScope(scope) }));
});
const copyFailedTarget = ref('');
const tokenCopied = ref(false);
watch(latestGatewayToken, () => {
  tokenCopied.value = false;
});
async function copyToken() {
  const issued = latestGatewayToken.value;
  if (!issued) return;
  const copied = await copyText(issued.token);
  if (issued === latestGatewayToken.value) tokenCopied.value = copied;
}
const rigId = useId();
const section = ref<'access' | 'rights'>('access');
const rightsPane = ref<HTMLElement>();
const addressTab = ref<HTMLButtonElement>();
const clientTab = ref<HTMLButtonElement>();
function changeSection(next: 'access' | 'rights', focus = false) {
  section.value = next;
  confirmRevoke.value = false;
  if (focus) (next === 'rights' ? clientTab : addressTab).value?.focus({ preventScroll: true });
}
function moveTab(event: KeyboardEvent) {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const target =
    event.key === 'Home'
      ? 'access'
      : event.key === 'End'
        ? 'rights'
        : section.value === 'access'
          ? 'rights'
          : 'access';
  changeSection(target, true);
}
watch(latestGatewayToken, async (issued) => {
  if (!issued || props.mode !== 'panel') return;
  changeSection('rights');
  await nextTick();
  rightsPane.value?.scrollTo({ top: 0, behavior: 'instant' });
  rightsPane.value
    ?.querySelector<HTMLElement>('.gw-token-row button')
    ?.focus({ preventScroll: true });
});

async function toggleAccess(event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  const enabled = input.checked;
  input.checked = !isClosed.value;
  await configureGatewayAccess(enabled);
}

const isOpen = computed(() => overviewPanel.value === 'gateway');
const isLive = computed(
  () => !isOffline.value && !isClosed.value && gatewayStatus.value?.running === true,
);
const apiUrl = computed(() => (isLive.value ? gatewayStatus.value?.apiBaseUrl || '' : ''));
const mcpUrl = computed(() => (isLive.value ? gatewayStatus.value?.mcpEndpointUrl || '' : ''));
const displayApiHost = computed(() => {
  if (isClosed.value) return t('gatewayNoExternal');
  if (!apiUrl.value) return t('gatewayUrlUnset');
  return apiUrl.value.replace(/^https?:\/\//i, '');
});

const isBusy = computed(() => {
  if (!isLive.value) return false;
  const slots = overviewCanvas.value?.slots ?? [];
  return slots.some((slot) => slot.kind === 'task' && slot.rootKind === 'local' && slot.isLive);
});
const activeClients = computed(() =>
  (gatewayStatus.value?.clients ?? []).filter((client) => !client.revokedAt),
);
const mcpClientCount = computed(
  () => activeClients.value.filter((client) => client.mcpEnabled).length,
);

selectClient(activeClients.value[0]);
watch(activeClients, (list) => {
  if (selectedId.value && !list.some((item) => item.id === selectedId.value)) selectClient(list[0]);
});

const badgeState = computed<'online' | 'busy' | 'offline' | 'closed' | 'unknown'>(() => {
  if (isOffline.value) return 'offline';
  if (!gatewayStatus.value) return 'unknown';
  if (!gatewayStatus.value.running) return 'offline';
  if (isClosed.value) return 'closed';
  return isBusy.value ? 'busy' : 'online';
});

const badgeText = computed(() => {
  if (badgeState.value === 'closed') return t('gatewayBadgeClosed');
  if (badgeState.value === 'busy') return t('gatewayBadgeBusy');
  if (badgeState.value === 'online') return t('gatewayBadgeOnline');
  if (badgeState.value === 'offline') return t('gatewayBadgeOffline');
  return t('gatewayBadgeUnknown');
});

function scopeLabel(scope: GatewayPermissionScope): string {
  switch (scope) {
    case 'observe':
      return t('gatewayScopeObserve');
    case 'interact':
      return t('gatewayScopeInteract');
    case 'search':
      return t('gatewayScopeSearch');
    case 'webfetch':
      return t('gatewayScopeWebfetch');
    case 'plugins':
      return t('gatewayScopePlugins');
    case 'workflows':
      return t('gatewayScopeWorkflows');
    case 'learning':
      return t('gatewayScopeLearning');
    case 'mcp':
      return t('gatewayScopeMcp');
  }
}

function toggleNewScope(scope: GatewayPermissionScope, checked: boolean) {
  const next = new Set(newClientScopes.value);
  if (checked) next.add(scope);
  else next.delete(scope);
  newClientScopes.value = GATEWAY_PERMISSION_SCOPES.filter((item) => next.has(item));
}

async function submitNewClient() {
  const name = newClientName.value.trim();
  if (!name) return;
  const scopes = GATEWAY_PERMISSION_SCOPES.filter((item) => newClientScopes.value.includes(item));
  const input = { name, scopes, mcpEnabled: scopes.includes('mcp'), ...restrictions.value };
  const ok = selectedClient.value
    ? await updateGatewayClient(selectedClient.value.id, input)
    : await createGatewayClient(input);
  if (ok) {
    const id = selectedId.value || latestGatewayToken.value?.clientId;
    selectClient(activeClients.value.find((client) => client.id === id));
  }
}

async function handleCopyUrl(value: string) {
  const allowedValues = new Set(
    [
      apiUrl.value,
      mcpUrl.value,
      tailscaleRemoteApiUrl.value,
      tailscaleRemoteMcpUrl.value,
      tailscaleSetupCmd.value,
    ].filter(Boolean),
  );
  if (!value || !allowedValues.has(value)) return;
  copyFailedTarget.value = '';
  if (!(await copyCliCommand(value))) {
    copyFailedTarget.value = value;
    setTimeout(() => {
      if (copyFailedTarget.value === value) copyFailedTarget.value = '';
    }, 2200);
  }
}

function onCardClick(event: MouseEvent) {
  if (isOffline.value) return;
  openOverviewPanel('gateway', event.currentTarget);
}
</script>

<template>
  <article
    v-if="mode === 'card'"
    class="bp-asset bp-gw-asset"
    data-role="gateway"
    :data-live="badgeState"
    :class="{ 'is-open': isOpen, 'has-copy': Boolean(apiUrl && isLive) }"
  >
    <button
      type="button"
      class="bp-hub-go"
      :disabled="isOffline"
      :aria-expanded="isOpen"
      :aria-label="`${t('gatewayCardTitleShort')} · ${badgeText} · ${displayApiHost}`"
      @click="onCardClick"
    >
      <GatewayDevice :is-live="isLive" :is-busy="isBusy" />

      <span class="bp-hub-title">
        <strong>{{ t('gatewayCardTitleShort') }}</strong>
        <span class="bp-signal" :data-state="badgeState">{{ badgeText }}</span>
      </span>
      <span class="bp-hub-kicker">
        <span class="bp-hub-address">{{ displayApiHost }}</span>
      </span>
    </button>

    <button
      v-if="apiUrl && isLive"
      type="button"
      class="bp-hub-copy"
      :class="{ 'is-copied': copiedCommand === apiUrl, 'is-failed': copyFailedTarget === apiUrl }"
      :aria-label="copyFailedTarget === apiUrl ? t('gatewayCopyFailed') : t('gatewayCopyUrl')"
      @click.stop="handleCopyUrl(apiUrl)"
    >
      <Transition name="icon-swap" mode="out-in">
        <i-lucide-check v-if="copiedCommand === apiUrl" key="ok" aria-hidden="true" />
        <i-lucide-alert-circle
          v-else-if="copyFailedTarget === apiUrl"
          key="err"
          aria-hidden="true"
        />
        <i-lucide-copy v-else key="cp" aria-hidden="true" />
      </Transition>
    </button>
  </article>

  <section v-else class="bp-settings" data-type="gateway" :aria-label="t('gatewayDrawerTitle')">
    <div class="bp-settings-top">
      <div class="bp-gw-head">
        <i-lucide-server aria-hidden="true" />
        <h2>{{ t('gatewayCardTitleShort') }}</h2>
      </div>
      <button
        type="button"
        class="bp-x"
        :aria-label="t('gatewayClosePanel')"
        @click="openOverviewPanel(null, null, true)"
      >
        <i-lucide-x aria-hidden="true" />
      </button>
    </div>

    <div class="gw-layout">
      <div class="gw-visual" :data-live="isLive">
        <div class="gw-orbit" aria-hidden="true"><i></i><i></i></div>
        <GatewayDevice :is-live="isLive" :is-busy="isBusy" />
        <div class="gw-caption">
          <strong>{{ t('gatewayCardTitleShort') }}</strong>
          <span class="bp-signal" :data-state="badgeState" role="status">{{ badgeText }}</span>
        </div>
        <small>{{ t('gatewayActiveCount', { count: activeClients.length }) }}</small>
      </div>
      <div class="gw-content">
        <div
          class="gw-tabs"
          role="tablist"
          :aria-label="t('gatewayCardTitleShort')"
          :data-active="section"
          @keydown="moveTab"
        >
          <button
            ref="addressTab"
            type="button"
            role="tab"
            data-tab="access"
            :id="rigId + '-address'"
            :aria-controls="rigId + '-endpoints'"
            :aria-selected="section === 'access'"
            :tabindex="section === 'access' ? 0 : -1"
            @click="changeSection('access')"
            >{{ t('gatewayTabAccess') }}</button
          >
          <button
            ref="clientTab"
            type="button"
            role="tab"
            data-tab="rights"
            :id="rigId + '-clients'"
            :aria-controls="rigId + '-permissions'"
            :aria-selected="section === 'rights'"
            :tabindex="section === 'rights' ? 0 : -1"
            @click="changeSection('rights')"
            >{{ t('gatewayTabRights') }}</button
          >
        </div>
        <p v-if="gatewayError" class="form-error" role="alert"
          >{{ t('gatewayCardTitleShort') }} · {{ gatewayError }}</p
        >
        <div class="gw-pages">
          <div
            role="tabpanel"
            class="gw-page gw-access"
            :id="rigId + '-endpoints'"
            :aria-labelledby="rigId + '-address'"
            :inert="section !== 'access'"
          >
            <label class="gw-switch" v-if="gatewayStatus?.externalEnabled !== undefined">
              <span
                ><strong>{{ t('gatewayExternal') }}</strong
                ><small>{{ t('gatewayDisableHint') }}</small></span
              >
              <input
                class="gw-toggle"
                type="checkbox"
                role="switch"
                :disabled="gatewayBusy || isOffline"
                :checked="!isClosed"
                @change="toggleAccess"
              />
            </label>
            <div class="gw-endpoint-grid" :class="{ 'is-closed': !isLive }">
              <div
                v-for="item in [
                  { name: t('gatewayApiLabel'), url: apiUrl },
                  { name: t('gatewayMcpLabel'), url: mcpUrl },
                ]"
                :key="item.name"
                class="gw-url-block"
              >
                <div class="gw-url-label">
                  <small>{{ item.name }}</small>
                  <button
                    v-if="item.name === t('gatewayMcpLabel')"
                    class="gw-link"
                    type="button"
                    @click="changeSection('rights', true)"
                    >{{ t('gatewayMcpGrant') }} <i-lucide-chevron-right aria-hidden="true"
                  /></button>
                </div>
                <div class="gw-url-row">
                  <div class="gw-url-copy">
                    <Transition name="gw-text">
                      <code :key="item.url || badgeState">{{
                        item.url || (isClosed ? t('gatewayNoExternal') : t('gatewayUrlUnset'))
                      }}</code>
                    </Transition>
                  </div>
                  <button
                    type="button"
                    class="icon-button"
                    :disabled="!item.url"
                    :aria-label="
                      (item.url && copyFailedTarget === item.url
                        ? t('gatewayCopyFailed')
                        : t('gatewayCopyUrl')) +
                      ' · ' +
                      item.name
                    "
                    @click="handleCopyUrl(item.url)"
                  >
                    <Transition name="icon-swap" mode="out-in">
                      <i-lucide-check
                        v-if="item.url && copiedCommand === item.url"
                        key="ok"
                        aria-hidden="true"
                      />
                      <i-lucide-copy v-else key="cp" aria-hidden="true" />
                    </Transition>
                  </button>
                </div>
              </div>
            </div>
            <label v-if="isLive && copyFailedTarget" class="gw-field"
              >{{ t('gatewayManualCopy') }}
              <input
                class="text-input"
                readonly
                :value="copyFailedTarget"
                @focus="($event.target as HTMLInputElement).select()"
              />
            </label>
            <div v-if="tailscaleStatus" class="gw-tailscale-box">
              <div class="gw-tailscale-head">
                <strong>{{ t('gatewayTailscaleTitle') }}</strong>
                <span class="bp-signal" :data-state="tailscaleBadgeState">{{
                  tailscaleBadgeText
                }}</span>
              </div>
              <small v-if="tailscaleIdentity" class="muted-copy">{{ tailscaleIdentity }}</small>
              <div class="gw-tailscale-controls">
                <SettingsSelect
                  :id="rigId + '-tailscale-mode'"
                  :label="t('gatewayTailscaleMode')"
                  :model-value="tailscaleMode"
                  :options="tailscaleModeOptions"
                  :disabled="gatewayBusy || isOffline"
                  @update:model-value="updateTailscaleMode"
                />
                <input
                  v-if="tailscaleMode === 'serve'"
                  type="number"
                  min="1"
                  max="65535"
                  class="text-input gw-tailscale-port"
                  :value="tailscaleServePort"
                  :placeholder="t('gatewayTailscaleServePort')"
                  :aria-label="t('gatewayTailscaleServePort')"
                  :disabled="gatewayBusy || isOffline"
                  @input="updateTailscalePort(($event.target as HTMLInputElement).value)"
                />
                <button
                  type="button"
                  class="primary-button small"
                  :disabled="gatewayBusy || isOffline || !tailscaleDirty || invalidServePort"
                  @click="applyTailscaleConfig"
                >
                  {{ t('gatewayTailscaleApply') }}
                </button>
              </div>
              <div
                v-if="tailscaleStatus.enabled && (tailscaleRemoteApiUrl || tailscaleRemoteMcpUrl)"
                class="gw-endpoint-grid"
              >
                <div
                  v-for="item in [
                    { name: t('gatewayTailscaleRemoteApi'), url: tailscaleRemoteApiUrl },
                    { name: t('gatewayTailscaleRemoteMcp'), url: tailscaleRemoteMcpUrl },
                  ]"
                  :key="item.name"
                  class="gw-url-block"
                >
                  <div class="gw-url-label">
                    <small>{{ item.name }}</small>
                  </div>
                  <div class="gw-url-row">
                    <div class="gw-url-copy">
                      <code>{{ item.url || t('gatewayUrlUnset') }}</code>
                    </div>
                    <button
                      type="button"
                      class="icon-button"
                      :disabled="!item.url"
                      :aria-label="t('gatewayCopyUrl') + ' · ' + item.name"
                      @click="handleCopyUrl(item.url)"
                    >
                      <Transition name="icon-swap" mode="out-in">
                        <i-lucide-check
                          v-if="item.url && copiedCommand === item.url"
                          key="ok"
                          aria-hidden="true"
                        />
                        <i-lucide-copy v-else key="cp" aria-hidden="true" />
                      </Transition>
                    </button>
                  </div>
                </div>
              </div>
              <div v-if="tailscaleSetupCmd" class="gw-url-block">
                <div class="gw-url-label">
                  <small>{{ t('gatewayTailscaleSetupCmd') }}</small>
                </div>
                <div class="gw-url-row">
                  <div class="gw-url-copy">
                    <code>{{ tailscaleSetupCmd }}</code>
                  </div>
                  <button
                    type="button"
                    class="icon-button"
                    :aria-label="t('gatewayCopyUrl') + ' · ' + t('gatewayTailscaleSetupCmd')"
                    @click="handleCopyUrl(tailscaleSetupCmd)"
                  >
                    <Transition name="icon-swap" mode="out-in">
                      <i-lucide-check
                        v-if="copiedCommand === tailscaleSetupCmd"
                        key="ok"
                        aria-hidden="true"
                      />
                      <i-lucide-copy v-else key="cp" aria-hidden="true" />
                    </Transition>
                  </button>
                </div>
              </div>
              <p v-if="tailscaleStatus.restartRequired" class="muted-copy">{{
                t('gatewayTailscaleRestartHint')
              }}</p>
              <p v-if="tailscaleStatus.warning" class="muted-copy">{{ tailscaleStatus.warning }}</p>
              <p v-if="tailscaleStatus.error" class="form-error" role="alert">{{
                tailscaleStatus.error
              }}</p>
            </div>
            <p class="bp-detail-note"
              ><i-lucide-shield-check aria-hidden="true" />{{
                tailscaleStatus?.enabled
                  ? t('gatewayTailscaleActiveNote')
                  : t('gatewayRemoteReserved')
              }}</p
            >
          </div>
          <div
            ref="rightsPane"
            class="gw-page gw-rights"
            role="tabpanel"
            :id="rigId + '-permissions'"
            :aria-labelledby="rigId + '-clients'"
            :inert="section !== 'rights'"
          >
            <div v-if="latestGatewayToken" class="gw-token-once" role="status">
              <div class="gw-token-head">
                <strong
                  >{{ t('gatewayTokenOnceTitle') }} · {{ latestGatewayToken.clientName }}</strong
                >
                <button type="button" class="secondary-button small" @click="dismissGatewayToken">
                  {{ t('gatewayDismissToken') }}
                </button>
              </div>
              <div class="gw-token-row">
                <code>{{ latestGatewayToken.token }}</code>
                <button type="button" class="primary-button small" @click="copyToken">
                  <Transition name="icon-swap" mode="out-in"
                    ><i-lucide-check v-if="tokenCopied" key="ok" aria-hidden="true" /><i-lucide-copy
                      v-else
                      key="cp"
                      aria-hidden="true"
                  /></Transition>
                  {{ tokenCopied ? t('copied') : t('copy') }}
                </button>
              </div>
            </div>

            <p v-if="activeClients.length" class="muted-copy">{{
              t('gatewayClientsSummary', { count: activeClients.length, mcp: mcpClientCount })
            }}</p>

            <div
              class="gw-chooser"
              role="group"
              :aria-label="t('gatewaySelectClient')"
              v-if="activeClients.length"
            >
              <button
                v-for="client in activeClients"
                :key="client.id"
                type="button"
                :aria-pressed="client.id === selectedId"
                :disabled="gatewayBusy"
                @click="selectClient(client)"
              >
                <span>{{ client.name }}</span
                ><small>{{ client.mcpEnabled ? 'MCP' : 'HTTP' }}</small>
              </button>
              <button
                type="button"
                :aria-pressed="!selectedId"
                :disabled="gatewayBusy"
                @click="selectClient()"
                ><i-lucide-plus aria-hidden="true" />{{ t('gatewayNew') }}</button
              >
            </div>
            <form
              v-if="gatewayStatus && !isOffline"
              class="gw-create-box"
              @input="dirty = true"
              @submit.prevent="submitNewClient"
            >
              <div class="gw-client-top"
                ><h3
                  ><Transition name="gw-text"
                    ><span :key="selectedClient ? 'granted' : 'create'">{{
                      selectedClient ? t('gatewayGranted') : t('gatewayCreateTitle')
                    }}</span></Transition
                  ></h3
                >
                <template v-if="selectedClient">
                  <code>{{ selectedClient.tokenHint }}</code>
                  <button
                    v-if="!confirmRevoke"
                    type="button"
                    class="secondary-button small"
                    :disabled="gatewayBusy"
                    @click="confirmRevoke = true"
                    >{{ t('gatewayRevokeButton') }}</button
                  >
                  <template v-else>
                    <span role="alert">{{ t('gatewayConfirmRevoke') }}</span>
                    <button
                      type="button"
                      class="secondary-button small"
                      @click="confirmRevoke = false"
                      >{{ t('gatewayKeep') }}</button
                    >
                    <button
                      type="button"
                      class="danger-button small"
                      :disabled="gatewayBusy"
                      @click="revokeGatewayClient(selectedClient.id)"
                      >{{ t('gatewayRevokeButton') }}</button
                    >
                  </template>
                </template>
              </div>
              <div class="inline-field">
                <input
                  v-model="newClientName"
                  type="text"
                  :aria-label="t('gatewayName')"
                  maxlength="80"
                  autocomplete="off"
                  class="text-input"
                  :placeholder="t('gatewayClientNamePlaceholder')"
                  :disabled="gatewayBusy"
                />
                <button
                  type="submit"
                  class="primary-button small"
                  :disabled="
                    gatewayBusy ||
                    !newClientName.trim() ||
                    (!selectedClient && !newClientScopes.length) ||
                    (Boolean(selectedClient) && !dirty)
                  "
                >
                  {{ selectedClient ? t('gatewaySave') : t('gatewayCreateButton') }}
                </button>
              </div>
              <div class="gw-grant-columns">
                <div class="gw-grants">
                  <div class="gw-scope-grid">
                    <label
                      v-for="scope in GATEWAY_PERMISSION_SCOPES"
                      :key="scope"
                      class="gw-scope-check"
                    >
                      <input
                        type="checkbox"
                        class="paw-checkbox"
                        :checked="newClientScopes.includes(scope)"
                        :disabled="gatewayBusy"
                        @change="toggleNewScope(scope, ($event.target as HTMLInputElement).checked)"
                      />
                      <span>{{ scopeLabel(scope) }}</span>
                    </label>
                  </div>
                  <details
                    class="gw-limits reveal-details"
                    :key="selectedId"
                    :open="Boolean(selectedClient && hasRestrictions)"
                  >
                    <summary
                      ><i-lucide-chevron-right aria-hidden="true" /><span>{{
                        t('gatewayRestrictions')
                      }}</span
                      ><small class="gw-limit-status" :class="{ 'is-active': hasRestrictions }">{{
                        hasRestrictions
                          ? t('gatewayLimitsActive', { count: restrictionCount })
                          : t('gatewayLimitsUnset')
                      }}</small></summary
                    >
                    <p class="muted-copy">{{ t('gatewayLimitHint') }}</p>
                    <div class="gw-limit-grid">
                      <label class="gw-field"
                        >{{ t('gatewayDomains')
                        }}<input
                          class="text-input"
                          v-model.trim="limits.domains"
                          placeholder="docs.python.org, github.com"
                          :disabled="gatewayBusy"
                      /></label>
                      <label class="gw-field"
                        >{{ t('gatewayTasks')
                        }}<input
                          class="text-input"
                          v-model.trim="limits.tasks"
                          :disabled="gatewayBusy"
                      /></label>
                      <label class="gw-field"
                        >{{ t('gatewayWorkflows')
                        }}<input
                          class="text-input"
                          v-model.trim="limits.workflows"
                          :disabled="gatewayBusy"
                          :list="rigId + '-workflows'"
                      /></label>
                      <label class="gw-field"
                        >{{ t('gatewayProfile')
                        }}<input
                          class="text-input"
                          v-model.trim="limits.profile"
                          :disabled="gatewayBusy"
                      /></label>
                      <datalist :id="rigId + '-workflows'"
                        ><option v-for="item in workflows" :key="item.id" :value="item.id">{{
                          item.name
                        }}</option></datalist
                      >
                    </div>
                    <button
                      v-if="currentProfile"
                      class="secondary-button small"
                      type="button"
                      :disabled="gatewayBusy"
                      @click="
                        limits.profile = currentProfile;
                        dirty = true;
                      "
                      >{{ t('gatewayThisProfile') }}</button
                    >
                  </details>
                </div>
                <section class="gw-preview" aria-live="polite">
                  <h3
                    ><Transition name="gw-text"
                      ><span :key="dirty || !selectedClient ? 'preview' : 'active'">{{
                        dirty || !selectedClient ? t('gatewayPending') : t('gatewayAvailability')
                      }}</span></Transition
                    ></h3
                  >
                  <TransitionGroup name="gw-permission" tag="div" class="gw-preview-list">
                    <div v-for="grant in grants" :key="grant.id" class="gw-permission-item">
                      <p
                        ><span
                          ><Transition name="gw-text"
                            ><span :key="grant.text">{{ grant.text }}</span></Transition
                          ></span
                        ></p
                      >
                    </div>
                    <div v-if="!grants.length" key="none" class="gw-permission-item"
                      ><p>{{ t('gatewayNoPermissions') }}</p></div
                    >
                  </TransitionGroup>
                </section>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bp-gw-asset {
  --tone: var(--success-fill);
  min-width: 0;
  position: relative;
  isolation: isolate;
  display: grid;
  border-radius: var(--r-card);
  box-shadow: var(--shadow-card);
  background: var(--surface-raised);
  border: 1px solid var(--line);
  transition:
    border-color 260ms,
    box-shadow 300ms,
    transform 420ms cubic-bezier(0.18, 1.21, 0.29, 1);
}

.bp-gw-asset[data-live='offline'],
.bp-gw-asset[data-live='unknown'] {
  --tone: var(--ink-tertiary);
}

.bp-gw-asset.is-open {
  border-color: color-mix(in srgb, var(--tone) 46%, var(--surface-raised));
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--tone) 8%, transparent),
    var(--shadow-card);
  background: color-mix(in srgb, var(--tone) 2.5%, var(--surface-raised));
}

.bp-hub-go {
  width: 100%;
  min-height: 0;
  min-width: 0;
  display: grid;
  align-items: center;
  align-content: center;
  gap: 1px 12px;
  padding: 6px 14px 6px 12px;
  grid-template-columns: clamp(52px, 21%, 90px) minmax(0, 1fr);
  grid-template-rows: repeat(2, minmax(0, 1fr));
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  border-radius: inherit;
  cursor: pointer;
}

.bp-gw-asset.has-copy .bp-hub-go {
  padding-right: 54px;
}

.bp-hub-go:disabled {
  cursor: default;
}

.bp-hub-title {
  grid-column: 2;
  grid-row: 1;
  align-self: end;
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.bp-hub-title strong {
  font-weight: 640;
  font-size: 15px;
  letter-spacing: -0.02em;
}

.bp-hub-kicker {
  grid-column: 2;
  grid-row: 2;
  align-self: start;
  min-width: 0;
}

.bp-hub-address {
  font: 500 12.5px / 1.45 var(--font-mono);
  color: var(--ink-secondary);
  letter-spacing: -0.02em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: block;
}

.bp-signal {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  font-size: 11.5px;
  font-weight: 520;
  color: var(--success-text);
}

.bp-signal::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--lamp);
}

.bp-signal[data-state='closed'],
.bp-signal[data-state='offline'],
.bp-signal[data-state='unknown'] {
  color: var(--ink-tertiary);
}

.bp-signal[data-state='closed']::before,
.bp-signal[data-state='offline']::before,
.bp-signal[data-state='unknown']::before {
  background: var(--ink-tertiary);
}

.bp-hub-copy {
  position: absolute;
  right: 14px;
  top: 50%;
  transform: translateY(-50%);
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: var(--surface-raised);
  color: var(--ink-secondary);
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
  transition:
    color 200ms,
    background 200ms,
    transform 220ms var(--ease-out);
}

.bp-hub-copy svg {
  width: 15px;
  height: 15px;
}

.bp-hub-copy.is-copied {
  color: var(--success-text);
  border-color: color-mix(in srgb, var(--success-fill) 40%, var(--line));
}

.bp-hub-copy.is-failed {
  color: var(--danger-text);
  border-color: color-mix(in srgb, var(--danger-fill) 40%, var(--line));
}

/* Inline panel */
.bp-settings {
  --tone: var(--success-fill);
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: 16px;
  background: var(--surface-raised);
  padding: 22px 24px;
  border-radius: var(--r-card);
  border: 1px solid var(--line);
  box-shadow: var(--shadow-card);
  min-width: 0;
}

.bp-settings-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.bp-gw-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.bp-settings-top h2 {
  font-size: 17px;
  font-weight: 670;
  letter-spacing: -0.02em;
}

.bp-x {
  display: grid;
  place-items: center;
  width: 31px;
  height: 31px;
  border-radius: 10px;
  border: none;
  background: var(--surface-sunken);
  color: var(--ink-secondary);
  cursor: pointer;
}

.bp-x svg {
  width: 16px;
  height: 16px;
}

.gw-endpoint-grid {
  display: grid;
  min-width: 0;
  gap: 14px;
  grid-template-columns: minmax(0, 1fr);
}
.gw-url-block {
  display: grid;
  min-width: 0;
  gap: 6px;
}
.gw-url-label {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
}
.gw-url-label small {
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
}
.gw-link {
  display: inline-flex;
  gap: 2px;
  align-items: center;
  border: 0;
  background: transparent;
  color: var(--accent-text);
  font-size: var(--text-xs);
  padding: 0;
}
.gw-link svg {
  width: 14px;
  height: 14px;
}

.gw-url-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 6px 5px 12px;
  border: 1px solid var(--line);
  border-radius: var(--r-panel);
  background: var(--surface-sunken);
  min-width: 0;
}

.gw-url-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.gw-text-enter-active,
.gw-text-leave-active {
  transition:
    opacity 180ms var(--ease-out),
    transform 300ms var(--ease-out);
}
.gw-text-enter-from {
  opacity: 0;
  transform: translateY(5px);
}
.gw-text-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.gw-url-copy code {
  grid-area: 1 / 1;
  overflow-wrap: anywhere;
  font-size: var(--text-xs);
  word-break: break-all;
  user-select: text;
}

.gw-token-once {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid color-mix(in srgb, var(--success-fill) 40%, var(--line));
  border-radius: var(--r-panel);
  background: var(--success-tint);
}

.gw-token-head,
.gw-token-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.gw-token-row code {
  font-size: var(--text-xs);
  word-break: break-all;
}

.gw-create-box {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 12px;
  padding: 0;
}

.gw-create-box h3 {
  font-size: var(--text-sm);
  font-weight: var(--weight-bold);
}

.gw-scope-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}
.gw-scope-check {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 10px;
  min-width: 0;
  border: 1px solid var(--line);
  font-size: var(--text-xs);
  color: var(--ink-secondary);
  cursor: pointer;
  transition:
    color 180ms var(--ease-out),
    border-color 220ms var(--ease-out),
    background-color 240ms var(--ease-out);
}
.gw-scope-check input {
  flex: none;
  margin: 0;
}
.gw-scope-check:has(:checked) {
  color: var(--accent-text);
  border-color: color-mix(in srgb, var(--accent) 28%, var(--line));
  background: color-mix(in srgb, var(--accent) 6%, var(--surface-raised));
}
.gw-scope-check:hover {
  border-color: color-mix(in srgb, var(--accent) 46%, var(--line));
}
.gw-scope-check:has(:disabled) {
  cursor: wait;
}

.gw-chooser,
.gw-grants,
.gw-preview,
.gw-field,
.gw-limit-grid,
.gw-grant-columns {
  min-width: 0;
  display: grid;
  gap: 8px;
  align-content: start;
}
.gw-chooser {
  display: flex;
  flex-wrap: wrap;
  padding: 4px;
  gap: 4px;
  border-radius: var(--r-control);
  background: var(--surface-sunken);
}
.gw-chooser button {
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: calc(var(--r-control) - 4px);
  font-size: var(--text-sm);
  color: var(--ink-secondary);
  transition:
    color 0.18s var(--ease-out),
    background 0.22s var(--ease-out),
    box-shadow 0.22s var(--ease-out);
}
.gw-chooser button:not([aria-pressed='true']):hover {
  color: var(--ink);
  background: var(--surface-raised);
}
.gw-chooser button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.gw-chooser button span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gw-chooser button[aria-pressed='true'] {
  background: var(--surface-raised);
  color: var(--ink);
  box-shadow: var(--shadow-card);
}
.gw-chooser button svg {
  width: 14px;
  height: 14px;
}
.gw-grant-columns {
  grid-template-columns: minmax(0, 1.42fr) minmax(0, 1fr);
  gap: 12px;
}
.gw-preview {
  padding: 12px;
  background: var(--surface-sunken);
  align-self: start;
  border: 1px solid var(--line);
  border-radius: var(--r-control);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.gw-create-box h3,
.gw-permission-item p > span {
  display: grid;
}
.gw-create-box h3 > span,
.gw-permission-item p > span > span {
  grid-area: 1/1;
}
.gw-preview-list {
  display: grid;
  gap: 0;
  min-width: 0;
}
.gw-permission-item {
  display: grid;
  grid-template-rows: 1fr;
  min-width: 0;
}
.gw-permission-item p {
  margin: 0;
  min-height: 0;
  overflow: hidden;
  display: flex;
  gap: 7px;
  align-items: baseline;
  line-height: 1.65;
}
.gw-permission-item p > span {
  min-width: 0;
}
.gw-permission-item p::before {
  width: 5px;
  height: 5px;
  flex: none;
  align-self: flex-start;
  margin-top: 0.6em;
  content: '';
  background: var(--ink-tertiary);
  border-radius: 100%;
}
.gw-permission-enter-active,
.gw-permission-leave-active {
  transition:
    grid-template-rows 0.32s var(--ease-out),
    opacity 0.19s var(--ease-out),
    transform 0.32s var(--ease-out);
}
.gw-permission-enter-from,
.gw-permission-leave-to {
  grid-template-rows: 0fr;
  opacity: 0;
  transform: translateY(-4px);
}
.gw-limit-status {
  margin-left: 4px;
  font-size: var(--text-xs);
  font-weight: var(--weight-regular);
  color: var(--ink-tertiary);
}
.gw-limit-status.is-active {
  color: var(--accent-text);
}
.gw-token-row svg {
  width: 14px;
  height: 14px;
}
.gw-preview p,
.gw-field {
  color: var(--ink-secondary);
  font-size: var(--text-xs);
}
.gw-limits summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: var(--weight-semibold);
  font-size: var(--text-sm);
  cursor: pointer;
}
.gw-limit-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 140px), 1fr));
  margin: 8px 0;
}
.gw-limit-grid input {
  min-width: 0;
  width: 100%;
}
.gw-create-box .inline-field {
  flex-wrap: wrap;
}
.gw-create-box .inline-field input {
  min-width: 0;
  flex: 1 1 160px;
}
@container desk (max-width:360px) {
  .gw-url-row {
    padding: 8px;
    gap: 4px;
  }
  .gw-url-copy code {
    font-size: 11px;
  }
  .bp-settings {
    padding: 12px;
  }
}

.gw-client-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.bp-detail-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  font-size: 12px;
  color: var(--ink-secondary);
}

.bp-detail-note svg {
  width: 14px;
  height: 14px;
  flex: none;
}

.bp-gw-asset :deep(.bp-rig > svg) {
  max-height: 100%;
  max-width: min(98%, 44cqh);
}
.bp-gw-asset .bp-art-box {
  min-height: 0;
}
@container hub (max-width:760px) {
  .bp-hub-go {
    gap: 1px 8px;
    grid-template-columns: 55px minmax(0, 1fr);
    padding: 5px 10px;
  }
  .bp-hub-title strong {
    font-size: 14px;
  }
  .bp-hub-address {
    font-size: 11px;
  }
  .bp-gw-asset.has-copy .bp-hub-go {
    padding-right: 43px;
  }
  .bp-hub-copy {
    width: 29px;
    height: 29px;
    right: 9px;
  }
}
@container hub (max-width:539px) {
  .bp-hub-go {
    grid-template-columns: clamp(32px, 8cqi, 48px) minmax(0, 1fr);
    padding: 4px 8px;
    gap: 0 6px;
  }
  .bp-hub-title {
    gap: 4px;
  }
  .bp-hub-title strong {
    font-size: 12.5px;
  }
  .bp-signal {
    font-size: 0;
    gap: 0;
  }
  .bp-hub-address {
    font-size: 10.5px;
  }
  .bp-gw-asset.has-copy .bp-hub-go {
    padding-right: 36px;
  }
  .bp-hub-copy {
    right: 6px;
    width: 26px;
    height: 26px;
    border-radius: 8px;
  }
}
@container hub (max-width:403px) {
  .bp-hub-kicker {
    display: none;
  }
  .bp-hub-title {
    grid-row: 1/-1;
    align-self: center;
  }
  .bp-hub-title strong {
    font-size: 12px;
    line-height: 1.15;
  }
  .bp-hub-go {
    padding: 4px 6px;
    grid-template-columns: 30px minmax(0, 1fr);
  }
  .bp-gw-asset.has-copy .bp-hub-go {
    padding-right: 35px;
  }
}

@media (hover: hover) {
  .bp-gw-asset:has(.bp-hub-go:not(:disabled)):hover {
    transform: translateY(-2px);
    border-color: color-mix(in srgb, var(--tone) 28%, var(--line));
  }
  .bp-gw-asset:hover .bp-hub-go:not(:disabled) :deep(.bp-device-top) {
    transform: translateY(-5px);
  }
  .bp-hub-copy:hover {
    color: var(--success-text);
    background: color-mix(in srgb, var(--success-fill) 7%, var(--surface-raised));
  }
}

.bp-gw-head svg {
  width: 19px;
  height: 19px;
  color: var(--ink-secondary);
}
.gw-layout {
  display: grid;
  min-height: 0;
  min-width: 0;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.9fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 24px;
}
.gw-visual {
  --mist: color-mix(in srgb, var(--accent) 10%, var(--surface-raised));
  position: relative;
  isolation: isolate;
  overflow: clip;
  display: grid;
  place-content: center;
  justify-items: center;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto;
  min-width: 0;
  gap: 8px;
  border-radius: var(--r-panel);
  border: 1px solid var(--line);
  background:
    radial-gradient(ellipse 86% 75% at 48% 32%, var(--mist), transparent),
    color-mix(in srgb, var(--surface-sunken) 60%, var(--surface-raised));
}
.gw-visual::before {
  content: '';
  position: absolute;
  inset: 0;
  background: radial-gradient(var(--line-strong) 0.65px, transparent 0.95px) 50% 50% / 16px 16px;
  opacity: 0.58;
  mask-image: linear-gradient(black, transparent 84%);
  z-index: -2;
}
.gw-visual .bp-art-box {
  grid-row: auto;
  width: min(80%, 164px);
  height: 124px;
}
.gw-visual :deep(.bp-rig > svg) {
  max-width: 144px;
}
.gw-visual small {
  padding-inline: 10px;
  text-align: center;
  font-size: var(--text-xs);
  color: var(--ink-secondary);
}
.gw-visual[data-live='false'] {
  --mist: var(--surface-sunken);
}
.gw-caption {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.gw-orbit {
  position: absolute;
  width: 88%;
  height: 18%;
  left: 6%;
  top: calc(41% - 9%);
  transform: rotate(-13deg);
  border-radius: 50%;
  border: 1px solid color-mix(in srgb, var(--accent) 20%, transparent);
  z-index: -1;
  transition: opacity 320ms;
}
.gw-orbit::before {
  content: '';
  position: absolute;
  inset: -12px -14%;
  border-radius: 50%;
  border: 1px dashed color-mix(in srgb, var(--accent) 15%, transparent);
}
.gw-orbit i {
  position: absolute;
  offset-path: ellipse(50% 50% at 50% 50%);
  left: 0;
  top: 0;
  width: 6px;
  height: 6px;
  background: currentColor;
  color: var(--accent);
  border-radius: 50%;
  box-shadow: 0 0 10px currentColor;
  animation: gateway-orbit 8s linear infinite;
}
.gw-orbit i + i {
  animation-delay: -4s;
  color: var(--success-fill);
}
.gw-visual[data-live='false'] .gw-orbit {
  opacity: 0;
}
.gw-visual[data-live='false'] i {
  animation-play-state: paused;
}
@keyframes gateway-orbit {
  to {
    offset-distance: 100%;
  }
}
.gw-content {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.gw-tabs {
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-self: start;
  max-width: 100%;
  background: var(--surface-sunken);
  isolation: isolate;
  padding: 4px;
  border-radius: var(--r-control);
}
.gw-tabs::before {
  content: '';
  position: absolute;
  inset: 4px auto 4px 4px;
  width: calc(50% - 4px);
  border-radius: calc(var(--r-control) - 4px);
  background: var(--surface-raised);
  box-shadow: var(--shadow-card);
  z-index: -1;
  transition: transform 350ms var(--ease-out);
}
.gw-tabs[data-active='rights']::before {
  transform: translateX(100%);
}
.gw-tabs button {
  min-height: 30px;
  border: none;
  background: transparent;
  padding: 4px 12px;
  border-radius: calc(var(--r-control) - 4px);
  font-size: var(--text-xs);
  color: var(--ink-secondary);
  transition: color 180ms var(--ease-out);
}
.gw-tabs [aria-selected='true'] {
  color: var(--ink);
  font-weight: var(--weight-semibold);
}
.gw-pages {
  min-height: 0;
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  overflow: clip;
}
.gw-page {
  grid-area: 1 / 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 13px;
  padding: 4px 7px 5px 3px;
  transition:
    opacity 190ms var(--ease-out) 55ms,
    transform 380ms var(--ease-out),
    visibility 0s;
}
.gw-page > * {
  flex-shrink: 0;
}
.gw-page[inert] {
  visibility: hidden;
  pointer-events: none;
  opacity: 0;
  transform: translateX(-14px);
  transition:
    opacity 140ms var(--ease-out),
    transform 260ms var(--ease-out),
    visibility 0s 260ms;
}
.gw-rights[inert] {
  transform: translateX(14px);
}
.gw-switch {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  font-size: var(--text-sm);
  padding-block: 4px;
  cursor: pointer;
}
.gw-switch span {
  display: grid;
  gap: 3px;
}
.gw-switch small {
  font-size: var(--text-xs);
  color: var(--ink-secondary);
}
.gw-switch input.gw-toggle {
  position: relative;
  appearance: none;
  margin: 0;
  display: block;
  flex: none;
  width: 38px;
  height: 22px;
  border: 0;
  border-radius: 20px;
  background: var(--ink-tertiary);
  cursor: pointer;
  transition: background 240ms var(--ease-out);
}
.gw-toggle::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  border-radius: 50%;
  width: 16px;
  height: 16px;
  background: white;
  box-shadow: 0 1px 4px #12263c26;
  transition: transform 320ms var(--ease-out);
}
.gw-switch input.gw-toggle:checked {
  background: var(--accent);
}
.gw-toggle:checked::after {
  transform: translateX(16px);
}
.gw-access .bp-detail-note {
  margin-top: 2px;
}
.gw-access .icon-button {
  width: 29px;
  height: 29px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--surface-raised);
}
.gw-endpoint-grid.is-closed .gw-url-copy {
  color: var(--ink-tertiary);
}
.gw-url-row,
.gw-url-copy {
  min-height: 28px;
  align-items: center;
}
.gw-tailscale-box {
  display: grid;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--surface-sunken);
  border: 1px solid var(--line);
}
.gw-tailscale-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.gw-tailscale-head strong {
  font-size: 13px;
  font-weight: 600;
}
.gw-tailscale-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.gw-tailscale-controls > :first-child {
  flex: 1 1 180px;
  min-width: 0;
}
.gw-tailscale-port {
  width: 96px;
}
.gw-rights {
  container: rights / inline-size;
}
.gw-token-once {
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
}
.gw-token-row code {
  flex: 1 1 200px;
}
@container rights (max-width:540px) {
  .gw-grant-columns {
    grid-template-columns: minmax(0, 1fr);
  }
}
@container rights (max-width:320px) {
  .gw-scope-check {
    padding: 6px;
    gap: 5px;
  }
  .gw-create-box .inline-field input {
    flex-basis: 100%;
  }
  .gw-create-box [type='submit'] {
    width: 100%;
  }
}
@container desk (max-width:760px) {
  .bp-settings {
    padding: 16px;
    gap: 10px;
  }
  .gw-layout {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: 56px minmax(0, 1fr);
    gap: 12px;
  }
  .gw-visual {
    grid-template-columns: 74px minmax(0, 1fr);
    grid-template-rows: auto auto;
    align-content: center;
    justify-items: start;
    column-gap: 12px;
    row-gap: 1px;
  }
  .gw-visual .bp-art-box {
    grid-row: 1 / span 2;
    width: 70px;
    height: 54px;
    align-self: center;
    justify-self: end;
  }
  .gw-caption {
    font-size: var(--text-sm);
  }
  .gw-visual small {
    padding: 0;
  }
  .gw-orbit {
    display: none;
  }
  .gw-content {
    gap: 6px;
  }
  .gw-tabs button {
    padding-inline: 7px;
  }
}
@container desk (max-width:480px) {
  .gw-layout {
    grid-template-rows: minmax(0, 1fr);
  }
  .gw-visual {
    display: none;
  }
  .gw-switch {
    font-size: var(--text-xs);
  }
  .gw-tabs {
    width: 100%;
  }
  .gw-page {
    gap: 10px;
  }
  .gw-url-block .gw-url-row {
    padding: 4px 5px 4px 8px;
  }
}

@container desk (max-height:450px) {
  .bp-settings {
    padding: 9px 12px;
    gap: 6px;
  }
  .gw-visual {
    display: none;
  }
  .gw-layout {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    gap: 0;
  }
  .gw-content {
    gap: 4px;
  }
  .gw-tabs button {
    min-height: 25px;
  }
}
@container hub (max-height:105px) and (max-width:975px) {
  .bp-hub-go {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
    padding: 4px 10px;
  }
  .bp-gw-asset.has-copy .bp-hub-go {
    padding-right: 40px;
  }
  .bp-hub-go .bp-art-box {
    display: none;
  }
  .bp-hub-title,
  .bp-hub-kicker {
    grid-column: 1;
  }
  .bp-hub-title strong {
    font-size: 13px;
  }
  .bp-hub-address {
    display: block;
    font-size: 11px;
  }
  .bp-hub-copy {
    right: 7px;
    width: 29px;
    height: 29px;
  }
}
@container hub (max-height:105px) and (max-width:665px) {
  .bp-hub-title .bp-signal {
    font-size: 0;
    gap: 0;
  }
  .bp-hub-address {
    font-size: 10px;
  }
}
@container hub (max-height:105px) and (max-width:504px) {
  .bp-hub-kicker {
    display: none;
  }
  .bp-hub-title {
    grid-row: 1/-1;
    align-self: center;
  }
}
@media (prefers-reduced-motion: reduce) {
  .bp-gw-asset,
  .gw-layout *,
  .gw-layout *::before,
  .gw-layout *::after,
  .bp-hub-copy {
    animation: none !important;
    transition: none !important;
  }
}
</style>
