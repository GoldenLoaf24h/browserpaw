# BrowserPaw npm package

Install **[BrowserPaw from the Chrome Web Store](https://chromewebstore.google.com/detail/browserpaw/kdghgnagnmhiajodpddfjelnfcdmdkac)**, then install the companion CLI with `npm install -g browserpaw@latest` (or run `npx browserpaw@latest setup`). `browserpaw setup` installs the local Native Messaging host (`com.browserpaw.nativehost`), registers the Chrome Web Store extension ID automatically, and installs the Agent Skill (`~/.agents/skills/browserpaw` by default, or `--skill-scope project` for `./.agents/skills/browserpaw`). For Chromium or offline fallback setups, load the staged `~/.browserpaw/extension` directory via Developer mode in `chrome://extensions`.

Run `browserpaw status` and `browserpaw doctor` to verify the connection, `browserpaw recipe find` to inspect learned workflows under `~/.browserpaw`, and `browserpaw help` to discover commands.
