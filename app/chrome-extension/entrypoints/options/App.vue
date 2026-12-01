<script setup lang="ts">
import { ref } from 'vue';
import { GITHUB_REPO_URL } from 'chrome-mcp-shared';
import { useConnectionStatus } from '@/common/connection-status';

const { status, reason } = useConnectionStatus();
const version = chrome.runtime.getManifest().version;
const installGuide = GITHUB_REPO_URL + '/blob/main/INSTALL.md';
const statusLabels = {
  checking: 'Checking',
  online: 'Connected',
  offline: 'Offline',
  unavailable: 'Unavailable',
};
const commands = [
  { name: 'Install or refresh the host', command: 'browserpaw setup' },
  { name: 'Diagnose and repair the connection', command: 'browserpaw doctor --fix' },
];
const copyMessage = ref('');

async function copyCommand(command: string) {
  try {
    await navigator.clipboard.writeText(command);
    copyMessage.value = 'Copied ' + command;
  } catch {
    copyMessage.value = 'Select the command to copy it.';
  }
}
</script>

<template>
  <main>
    <h1>BrowserPaw Setup</h1>
    <dl>
      <div>
        <dt>Chrome extension</dt>
        <dd>v{{ version }}</dd>
      </div>
      <div>
        <dt>Native Host</dt>
        <dd role="status">{{ statusLabels[status] }}</dd>
      </div>
    </dl>
    <p v-if="reason" role="status">{{ reason }}</p>
    <p>Run these commands in your terminal after installing the BrowserPaw CLI.</p>
    <ul aria-label="Setup commands">
      <li v-for="entry in commands" :key="entry.command">
        <div>{{ entry.name }}</div>
        <code>{{ entry.command }}</code>
        <button
          type="button"
          :aria-label="'Copy ' + entry.command"
          @click="copyCommand(entry.command)"
        >
          Copy
        </button>
      </li>
    </ul>
    <p v-if="copyMessage" role="status">{{ copyMessage }}</p>
    <a :href="installGuide">Installation instructions</a>
  </main>
</template>

<style>
:root {
  color-scheme: light dark;
  font:
    15px/1.5 system-ui,
    sans-serif;
}

main {
  max-width: 38rem;
  margin: 3rem auto;
  padding: 0 1.25rem;
}

dl {
  border-block: 1px solid GrayText;
  padding: 0.6rem 0;
}

dl div {
  display: flex;
  justify-content: space-between;
  gap: 1rem;
}

dd {
  margin: 0;
  font-weight: 600;
}

ul {
  padding-inline-start: 1.5rem;
}

li {
  margin: 0.6rem 0;
}

code {
  margin-inline-end: 0.6rem;
}

button {
  font: inherit;
  cursor: pointer;
}
</style>
