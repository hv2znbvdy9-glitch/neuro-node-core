'use strict';

const { execFile } = require('node:child_process');
const http = require('node:http');
const { promisify } = require('node:util');
const { sendJson } = require('./http');

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 5000;

async function runReadOnly(command, args) {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 32 * 1024,
      windowsHide: true,
    });
    return { available: true, output: stdout.trim() };
  } catch (error) {
    return { available: false, output: '', error: error.code === 'ENOENT' ? 'not-installed' : 'unavailable' };
  }
}

async function collectSecuritySnapshot(platform = process.platform) {
  if (platform === 'win32') {
    const script = [
      '$ErrorActionPreference = "Stop"',
      '$d = Get-MpComputerStatus',
      '$f = Get-NetFirewallProfile | Select-Object Name, Enabled',
      '[PSCustomObject]@{ defender = [PSCustomObject]@{ available = $true; realTimeProtectionEnabled = $d.RealTimeProtectionEnabled; antivirusEnabled = $d.AntivirusEnabled }; firewall = $f } | ConvertTo-Json -Compress -Depth 4',
    ].join('; ');
    const result = await runReadOnly('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    let details = null;
    if (result.available) {
      try {
        details = JSON.parse(result.output);
      } catch {
        return { platform, collectedAt: new Date().toISOString(), error: 'invalid-system-response' };
      }
    }
    return { platform, collectedAt: new Date().toISOString(), ...details ?? { defender: result, firewall: result } };
  }

  if (platform === 'linux') {
    const [ufw, nft, firewalld] = await Promise.all([
      runReadOnly('ufw', ['status', 'verbose']),
      runReadOnly('nft', ['list', 'ruleset']),
      runReadOnly('firewall-cmd', ['--state']),
    ]);
    const summarize = (result) => {
      if (!result.available) return result;
      return { available: true, status: result.output.split(/\r?\n/, 1)[0] || 'no rules reported' };
    };
    const nftSummary = nft.available
      ? { available: true, rulesetPresent: nft.output.trim().length > 0 }
      : nft;
    return {
      platform,
      collectedAt: new Date().toISOString(),
      defender: { available: false, reason: 'not-applicable' },
      firewall: { ufw: summarize(ufw), nft: nftSummary, firewalld: summarize(firewalld) },
    };
  }

  if (platform === 'darwin') {
    const firewall = await runReadOnly('/usr/libexec/ApplicationFirewall/socketfilterfw', ['--getglobalstate']);
    return {
      platform,
      collectedAt: new Date().toISOString(),
      defender: { available: false, reason: 'not-applicable' },
      firewall,
    };
  }

  return {
    platform,
    collectedAt: new Date().toISOString(),
    defender: { available: false, reason: 'unsupported-platform' },
    firewall: { available: false, reason: 'unsupported-platform' },
  };
}

function createSecurityServer(collector = collectSecuritySnapshot) {
  return http.createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/health') {
      return sendJson(response, 200, { status: 'ok' });
    }
    if (request.method === 'GET' && pathname === '/snapshot') {
      try {
        return sendJson(response, 200, await collector());
      } catch {
        return sendJson(response, 500, { error: 'Unable to collect local security status' });
      }
    }
    return sendJson(response, 404, { error: 'Not found' });
  });
}

module.exports = { collectSecuritySnapshot, createSecurityServer };
