'use strict';

const mcpEnabled = document.querySelector('#mcp-enabled');
const mcpOptions = document.querySelector('#mcp-options');
const mcpNetwork = document.querySelector('#mcp-network');
const mcpPort = document.querySelector('#mcp-port');
const mcpCopy = document.querySelector('#mcp-copy');
const mcpStatus = document.querySelector('#mcp-status');
let mcpBusy = false;
let mcpRunning = false;

function setNetworks(networks, selected) {
  mcpNetwork.replaceChildren(...networks.map(item => new Option(item.label, item.address)));
  if (networks.some(item => item.address === selected)) mcpNetwork.value = selected;
}

function displayMcpControls() {
  mcpOptions.hidden = !mcpEnabled.checked;
  mcpEnabled.disabled = mcpBusy;
  mcpNetwork.disabled = mcpBusy;
  mcpPort.disabled = mcpBusy;
  mcpCopy.disabled = mcpBusy || !mcpRunning;
}

function mcpError(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
}

async function updateMcp() {
  if (mcpBusy) return;
  mcpBusy = true;
  displayMcpControls();
  try {
    const config = await tablet.mcpChange({
      enabled: mcpEnabled.checked, host: mcpNetwork.value, port: mcpPort.valueAsNumber,
    });
    mcpRunning = config.enabled;
    setNetworks(config.networks, config.host);
    mcpPort.value = config.port;
    mcpStatus.textContent = mcpRunning ? `MCP 已监听 ${config.host}:${config.port}` : '';
  } catch (error) {
    const config = await tablet.mcpConfig().catch(() => null);
    mcpRunning = !!config?.enabled;
    mcpStatus.textContent = mcpError(error);
    if (mcpRunning) mcpStatus.textContent += ` · 仍在监听 ${config.host}:${config.port}`;
  } finally {
    mcpBusy = false;
    displayMcpControls();
  }
}

mcpEnabled.addEventListener('change', () => {
  displayMcpControls();
  void updateMcp();
});
for (const input of [mcpNetwork, mcpPort]) {
  input.addEventListener('change', () => void updateMcp());
}
mcpCopy.addEventListener('click', async () => {
  try {
    await tablet.mcpCopy();
    mcpStatus.textContent = '已复制 Agent 接入提示词';
  } catch (error) {
    mcpStatus.textContent = mcpError(error);
  }
});
void tablet.mcpConfig().then(config => {
  mcpEnabled.checked = config.enabled;
  mcpRunning = config.enabled;
  setNetworks(config.networks, config.host);
  mcpPort.value = config.port;
  displayMcpControls();
}).catch(error => { mcpStatus.textContent = mcpError(error); });
