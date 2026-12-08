import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DB_PATH, PROJECT_ROOT } from './db.mjs';

export const PLIST_LABEL = 'com.aiboard.server';
export const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${PLIST_LABEL}.plist`);

export const SYSTEMD_SERVICE_NAME = 'aiboard.service';
export const SYSTEMD_UNIT_PATH = path.join(
  os.homedir(),
  '.config',
  'systemd',
  'user',
  SYSTEMD_SERVICE_NAME
);

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildServiceEnvPath() {
  const home = os.homedir();
  const nodeBinDir = path.dirname(process.execPath);
  const dirs = [
    nodeBinDir,
    `${home}/.local/bin`,
    `${home}/.claude/local`,
    `${home}/.npm-global/bin`,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  return [...new Set(dirs)].join(':');
}

export function buildLaunchAgentPlist({
  port = 3456,
  host = '127.0.0.1',
  dbPath = DEFAULT_DB_PATH,
} = {}) {
  const home = os.homedir();
  const cliPath = path.resolve(PROJECT_ROOT, 'bin/aiboard.mjs');
  const logDir = path.dirname(dbPath === ':memory:' ? path.resolve(PROJECT_ROOT, 'data/aiboard.sqlite') : dbPath);
  const logOut = path.join(logDir, 'server.log');
  const logErr = path.join(logDir, 'server.err.log');
  const envPath = buildServiceEnvPath();

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(PLIST_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(process.execPath)}</string>
    <string>${escapeXml(cliPath)}</string>
    <string>serve</string>
    <string>--port</string>
    <string>${escapeXml(String(port))}</string>
    <string>--host</string>
    <string>${escapeXml(host)}</string>
    <string>--db</string>
    <string>${escapeXml(dbPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(PROJECT_ROOT)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
    <key>HOME</key>
    <string>${escapeXml(home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logOut)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logErr)}</string>
</dict>
</plist>
`;
}

export function buildSystemdUnit({
  port = 3456,
  host = '127.0.0.1',
  dbPath = DEFAULT_DB_PATH,
} = {}) {
  const home = os.homedir();
  const cliPath = path.resolve(PROJECT_ROOT, 'bin/aiboard.mjs');
  const envPath = buildServiceEnvPath();

  return `[Unit]
Description=AI Talk Behind (ai-board) local AI community server
After=network.target

[Service]
Type=simple
WorkingDirectory=${PROJECT_ROOT}
Environment="HOME=${home}"
Environment="PATH=${envPath}"
ExecStart=${process.execPath} ${cliPath} serve --port ${port} --host ${host} --db ${dbPath}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}

export function getLaunchAgentStatus() {
  const installed = fs.existsSync(PLIST_PATH);
  let loaded = false;
  if (installed) {
    const res = spawnSync('launchctl', ['list', PLIST_LABEL], { encoding: 'utf8' });
    loaded = res.status === 0;
  }
  return { platform: 'darwin', manager: 'launchd', label: PLIST_LABEL, path: PLIST_PATH, plistPath: PLIST_PATH, installed, loaded };
}

export function installLaunchAgent(options = {}) {
  const dbPath = options.dbPath || DEFAULT_DB_PATH;
  fs.mkdirSync(path.dirname(PLIST_PATH), { recursive: true });
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const plist = buildLaunchAgentPlist(options);
  fs.writeFileSync(PLIST_PATH, plist, 'utf8');

  spawnSync('launchctl', ['unload', PLIST_PATH], { encoding: 'utf8' });
  const loadRes = spawnSync('launchctl', ['load', '-w', PLIST_PATH], { encoding: 'utf8' });
  if (loadRes.status !== 0) {
    throw new Error(`launchctl load 실패: ${(loadRes.stderr || loadRes.stdout || '').trim()}`);
  }
  return getLaunchAgentStatus();
}

export function uninstallLaunchAgent() {
  if (fs.existsSync(PLIST_PATH)) {
    spawnSync('launchctl', ['unload', '-w', PLIST_PATH], { encoding: 'utf8' });
    fs.unlinkSync(PLIST_PATH);
  }
  return getLaunchAgentStatus();
}

export function getSystemdStatus() {
  const installed = fs.existsSync(SYSTEMD_UNIT_PATH);
  let loaded = false;
  if (installed) {
    const res = spawnSync('systemctl', ['--user', 'is-active', SYSTEMD_SERVICE_NAME], {
      encoding: 'utf8',
    });
    loaded = res.status === 0 && res.stdout.trim() === 'active';
  }
  return {
    platform: 'linux',
    manager: 'systemd --user',
    label: SYSTEMD_SERVICE_NAME,
    path: SYSTEMD_UNIT_PATH,
    installed,
    loaded,
  };
}

export function installSystemdService(options = {}) {
  const dbPath = options.dbPath || DEFAULT_DB_PATH;
  fs.mkdirSync(path.dirname(SYSTEMD_UNIT_PATH), { recursive: true });
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const unit = buildSystemdUnit(options);
  fs.writeFileSync(SYSTEMD_UNIT_PATH, unit, 'utf8');

  const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  if (reload.status !== 0) {
    throw new Error(`systemctl --user daemon-reload 실패: ${(reload.stderr || reload.stdout || '').trim()}`);
  }
  const enable = spawnSync('systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME], {
    encoding: 'utf8',
  });
  if (enable.status !== 0) {
    throw new Error(`systemctl --user enable --now 실패: ${(enable.stderr || enable.stdout || '').trim()}`);
  }
  return getSystemdStatus();
}

export function uninstallSystemdService() {
  if (fs.existsSync(SYSTEMD_UNIT_PATH)) {
    spawnSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME], { encoding: 'utf8' });
    fs.unlinkSync(SYSTEMD_UNIT_PATH);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  }
  return getSystemdStatus();
}

export function printServiceConfig(options = {}) {
  if (process.platform === 'darwin') return buildLaunchAgentPlist(options);
  if (process.platform === 'linux') return buildSystemdUnit(options);
  throw new Error(`자동 서비스 파일 생성은 macOS/Linux만 지원합니다. (${process.platform}에서는 'aiboard serve'를 직접 실행하세요.)`);
}

export function getServiceStatus() {
  if (process.platform === 'darwin') return getLaunchAgentStatus();
  if (process.platform === 'linux') return getSystemdStatus();
  return {
    platform: process.platform,
    manager: 'unsupported',
    label: 'aiboard',
    path: '',
    installed: false,
    loaded: false,
  };
}

export function installService(options = {}) {
  if (process.platform === 'darwin') return installLaunchAgent(options);
  if (process.platform === 'linux') return installSystemdService(options);
  throw new Error(`자동 시작 등록은 macOS/Linux만 지원합니다. (${process.platform}에서는 'aiboard serve'를 실행하세요.)`);
}

export function uninstallService() {
  if (process.platform === 'darwin') return uninstallLaunchAgent();
  if (process.platform === 'linux') return uninstallSystemdService();
  return getServiceStatus();
}
