import * as dotenv from 'dotenv';
import * as path from 'path';
import * as http from 'http';
import * as crypto from 'crypto';
import * as cron from 'node-cron';
import { loadState } from './state';
import { MessageTracker } from './messageTracker';
import { checkNewTransactions, NotifierConfig, sendDailyReport } from './notifier';

// Override console methods to automatically prefix logs with an ISO timestamp
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;
const originalInfo = console.info;

const getTimestamp = () => `[${new Date().toLocaleString('sv')}]`;

console.log = (...args) => originalLog(getTimestamp(), ...args);
console.error = (...args) => originalError(getTimestamp(), ...args);
console.warn = (...args) => originalWarn(getTimestamp(), ...args);
console.info = (...args) => originalInfo(getTimestamp(), ...args);

// Load environment variables from .env file
dotenv.config();

/**
 * Timing-safe comparison to prevent timing side-channel attacks.
 */
function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validates the API key sent via 'Authorization: Bearer <key>' or 'X-API-Key: <key>'.
 */
function isAuthorized(req: http.IncomingMessage, apiKey: string): boolean {
  const authHeader = req.headers['authorization'];
  const apiKeyHeader = req.headers['x-api-key'];
  let token = '';

  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    token = authHeader.substring(7);
  } else if (apiKeyHeader) {
    token = String(apiKeyHeader);
  }

  return !!token && safeCompare(token, apiKey);
}

/**
 * Starts a lightweight HTTP server to listen for push hook triggers.
 */
function startHttpServer(port: number, apiKey: string | undefined, triggerScan: () => Promise<void>, triggerReport: () => Promise<void>) {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && (req.url === '/scan' || req.url === '/report') && apiKey && !isAuthorized(req, apiKey)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: Invalid or missing API key' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/scan') {
      console.log('Received HTTP trigger on POST /scan. Launching database check...');
      
      // Run the scan asynchronously so we can return a response immediately
      triggerScan().catch(err => {
        console.error('HTTP-triggered scan failed:', err);
      });

      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'Scan triggered' }));
    } else if (req.method === 'POST' && req.url === '/report') {
      console.log('Received HTTP trigger on POST /report. Launching daily report generator...');
      
      // Run the report asynchronously so we can return a response immediately
      triggerReport().catch(err => {
        console.error('HTTP-triggered daily report failed:', err);
      });

      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'Daily report triggered' }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found. Exposes POST /scan and POST /report' }));
    }
  });

  server.listen(port, () => {
    console.log(`HTTP hook listener running on port ${port}. Exposes POST /scan and POST /report`);
  });
}

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Error: Missing required environment variable ${name}`);
    process.exit(1);
  }
  return value.trim();
}

function getOptionalEnv(name: string, defaultValue: string): string {
  const value = process.env[name];
  return value ? value.trim() : defaultValue;
}

async function main() {
  console.log('Starting Actual Budget Notifier Service...');

  // Validate and read configuration
  const actualServerUrl = getRequiredEnv('ACTUAL_SERVER_URL');
  const actualServerPassword = getRequiredEnv('ACTUAL_SERVER_PASSWORD');
  const actualBudgetSyncId = getRequiredEnv('ACTUAL_BUDGET_SYNC_ID');
  const discordWebhookUrl = getRequiredEnv('DISCORD_WEBHOOK_URL');

  const actualEncryptionPassword = process.env.ACTUAL_ENCRYPTION_PASSWORD || undefined;
  
  const scanIntervalMinutesStr = getOptionalEnv('SCAN_INTERVAL_MINUTES', '5');
  const scanIntervalMinutes = parseInt(scanIntervalMinutesStr, 10);
  if (isNaN(scanIntervalMinutes) || scanIntervalMinutes <= 0) {
    console.error(`Invalid SCAN_INTERVAL_MINUTES: ${scanIntervalMinutesStr}. Must be a positive integer.`);
    process.exit(1);
  }

  const lookbackDaysStr = getOptionalEnv('LOOKBACK_DAYS', '7');
  const lookbackDays = parseInt(lookbackDaysStr, 10);
  if (isNaN(lookbackDays) || lookbackDays <= 0) {
    console.error(`Invalid LOOKBACK_DAYS: ${lookbackDaysStr}. Must be a positive integer.`);
    process.exit(1);
  }

  const actualDataDir = getOptionalEnv('ACTUAL_DATA_DIR', 'data/actual-data');
  const stateFilePath = getOptionalEnv('STATE_FILE_PATH', 'data/state.json');
  const triggerBankSync = getOptionalEnv('TRIGGER_BANK_SYNC', 'false').toLowerCase() === 'true';

  const retentionDaysStr = getOptionalEnv('MESSAGE_RETENTION_DAYS', '0');
  const messageRetentionDays = Number(retentionDaysStr);
  if (isNaN(messageRetentionDays) || messageRetentionDays < 0) {
    console.error(`Invalid MESSAGE_RETENTION_DAYS: ${retentionDaysStr}. Must be 0 (keep forever) or a positive number.`);
    process.exit(1);
  }
  const messageStorePath = path.resolve(getOptionalEnv('MESSAGE_STORE_PATH', 'data/discord-messages.json'));

  const config: NotifierConfig = {
    actualServerUrl,
    actualServerPassword,
    actualBudgetSyncId,
    actualEncryptionPassword,
    actualDataDir: path.resolve(actualDataDir),
    discordWebhookUrl,
    lookbackDays,
    stateFilePath: path.resolve(stateFilePath),
    triggerBankSync,
    dailyReportCron: getOptionalEnv('DAILY_REPORT_CRON', '0 20 * * *'),
    dailyReportTz: getOptionalEnv('DAILY_REPORT_TZ', 'America/Chicago'),
    dailyReportStyle: getOptionalEnv('DAILY_REPORT_STYLE', 'standard')
  };

  const apiKey = process.env.API_KEY?.trim() || undefined;
  if (!apiKey) {
    console.warn('WARNING: API_KEY is not set. POST /scan and POST /report are unauthenticated.');
  }

  console.log('--- Configuration ---');
  console.log(`Server URL:         ${config.actualServerUrl}`);
  console.log(`Sync ID:            ${config.actualBudgetSyncId}`);
  console.log(`Encryption Enabled: ${config.actualEncryptionPassword ? 'Yes' : 'No'}`);
  console.log(`Lookback Days:      ${config.lookbackDays}`);
  console.log(`Interval:           ${scanIntervalMinutes} minute(s)`);
  console.log(`Trigger Bank Sync:  ${config.triggerBankSync}`);
  console.log(`Daily Report Cron:  ${config.dailyReportCron} (${config.dailyReportTz})`);
  console.log(`Daily Report Style: ${config.dailyReportStyle}`);
  console.log(`API Key Required:   ${apiKey ? 'Yes' : 'No'}`);
  console.log(`Message Retention:  ${messageRetentionDays > 0 ? `${messageRetentionDays} day(s)` : 'Keep forever'}`);
  console.log(`Data Directory:     ${config.actualDataDir}`);
  console.log(`State File Path:    ${config.stateFilePath}`);
  console.log('---------------------');

  // Load state
  console.log(`Loading state from ${config.stateFilePath}...`);
  const state = loadState(config.stateFilePath);
  console.log(`State loaded. Currently tracking ${Object.keys(state.notifiedTransactions).length} transaction(s).`);

  const tracker = new MessageTracker(messageStorePath, messageRetentionDays);
  if (tracker.enabled) {
    console.log(`Tracking ${tracker.count} Discord message(s) for deletion after ${messageRetentionDays} day(s) (${messageStorePath}).`);
  }

  // Validate port configuration
  const portStr = getOptionalEnv('PORT', '3000');
  const port = parseInt(portStr, 10);
  if (isNaN(port) || port <= 0) {
    console.error(`Invalid PORT: ${portStr}. Must be a positive integer.`);
    process.exit(1);
  }

  // Scanner lock to prevent concurrent database opens (which locks sqlite)
  let isScanning = false;
  const triggerScan = async () => {
    if (isScanning) {
      console.log('Scan already in progress. Skipping concurrent trigger.');
      return;
    }
    isScanning = true;
    try {
      await checkNewTransactions(config, state, tracker);
    } catch (error) {
      console.error('Scan execution failed:', error);
    }
    try {
      await tracker.deleteExpired(config.discordWebhookUrl);
    } catch (error) {
      console.error('Deleting old Discord messages failed:', error);
    } finally {
      isScanning = false;
    }
  };

  // Wrapper for manual report triggers to prevent concurrency lock issues
  const triggerReport = async () => {
    if (isScanning) {
      console.log('Scan or report already in progress. Skipping manual report trigger.');
      return;
    }
    await runDailyReportSafe();
  };

  // Start the HTTP hook server
  startHttpServer(port, apiKey, triggerScan, triggerReport);

  // Helper to run daily report with locking
  const runDailyReportSafe = async () => {
    isScanning = true;
    console.log('\n--- Starting Daily Budget Report Scan ---');
    try {
      await sendDailyReport(config, tracker);
      console.log('--- Daily Budget Report Scan Completed ---');
    } catch (err) {
      console.error('Failed to run daily budget report:', err);
    } finally {
      isScanning = false;
    }
  };

  // Schedule the daily budget report cron task
  console.log(`Scheduling Daily Report: ${config.dailyReportCron} in timezone ${config.dailyReportTz}`);
  cron.schedule(config.dailyReportCron, async () => {
    if (isScanning) {
      console.log('Daily Report: Scan already in progress. Delaying report run...');
      setTimeout(async () => {
        if (isScanning) {
          console.log('Daily Report: Scan still in progress. Skipping today\'s report.');
          return;
        }
        await runDailyReportSafe();
      }, 30000);
      return;
    }
    await runDailyReportSafe();
  }, {
    scheduled: true,
    timezone: config.dailyReportTz
  });

  // Recursive timeout loop to check for transactions as a backup.
  const runLoop = async () => {
    console.log('\n--- Starting Scheduled Scan ---');
    await triggerScan();
    console.log(`--- Scheduled Scan Completed. Waiting ${scanIntervalMinutes} minute(s) ---`);
    setTimeout(runLoop, scanIntervalMinutes * 60 * 1000);
  };

  // Run the first scan immediately
  runLoop();
}

// Handle termination signals gracefully
process.on('SIGINT', () => {
  console.log('Received SIGINT, shutting down notifier service...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('Received SIGTERM, shutting down notifier service...');
  process.exit(0);
});

// @actual-app/api schedules background work (e.g. advanceSchedulesService) on
// timers. If a budget fails to open or is closed before that work runs, it
// throws on a null database outside any of our awaits and would kill the
// process. Each scan re-inits the API, so log those and keep running; any
// other uncaught error still exits.
const isActualApiBackgroundError = (err: unknown): boolean =>
  err instanceof Error && typeof err.stack === 'string' && err.stack.includes('@actual-app/api');

process.on('uncaughtException', (err) => {
  if (isActualApiBackgroundError(err)) {
    console.error('Ignoring background error from @actual-app/api:', err);
    return;
  }
  console.error('Uncaught exception, exiting:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  if (isActualApiBackgroundError(reason)) {
    console.error('Ignoring background rejection from @actual-app/api:', reason);
    return;
  }
  console.error('Unhandled rejection, exiting:', reason);
  process.exit(1);
});

main().catch(error => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
