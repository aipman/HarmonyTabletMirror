'use strict';

const mcpEnabled = document.querySelector('#mcp-enabled');
const mcpOptions = document.querySelector('#mcp-options');
const mcpNetwork = document.querySelector('#mcp-network');
const mcpPort = document.querySelector('#mcp-port');
const mcpCopy = document.querySelector('#mcp-copy');
const mcpStatus = document.querySelector('#mcp-status');
const mcpActivity = document.querySelector('#mcp-activity');
const runningCommands = new Map();
const activityLabels = { running: '执行中', completed: '已完成', failed: '调用失败' };

tablet.mcpActivity(entry => {
  if (entry.status === 'running') runningCommands.set(entry.id, entry);
  else runningCommands.delete(entry.id);
  const latest = [...runningCommands.values()].at(-1) ?? entry;
  mcpActivity.textContent = [latest.agent || t('未命名 Agent'), latest.command, t(activityLabels[latest.status])].join(' · ');
  mcpActivity.dataset.status = latest.status;
});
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
    mcpStatus.textContent = mcpRunning ? t('MCP 已监听 {host}:{port}', config) : '';
  } catch (error) {
    const config = await tablet.mcpConfig().catch(() => null);
    mcpRunning = !!config?.enabled;
    mcpStatus.textContent = message(error);
    if (mcpRunning) mcpStatus.textContent += t(' · 仍在监听 {host}:{port}', config);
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
    mcpStatus.textContent = t('已复制 Agent 接入提示词');
  } catch (error) {
    mcpStatus.textContent = message(error);
  }
});
void tablet.mcpConfig().then(config => {
  mcpEnabled.checked = config.enabled;
  mcpRunning = config.enabled;
  setNetworks(config.networks, config.host);
  mcpPort.value = config.port;
  displayMcpControls();
}).catch(error => { mcpStatus.textContent = message(error); });
