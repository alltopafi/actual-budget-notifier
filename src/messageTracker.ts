import * as fs from 'fs';
import * as path from 'path';

export interface TrackedMessage {
  id: string;
  sentAt: string; // ISO timestamp
  failedDeletes?: number;
}

// Stop retrying a message whose delete keeps failing (e.g. 403), so it is not retried forever.
const MAX_DELETE_ATTEMPTS = 5;
// Keep each sweep small; scans run often, so a backlog drains over a few runs.
const MAX_DELETES_PER_SWEEP = 25;

/**
 * Remembers the Discord messages this service posted through the webhook, and
 * deletes them through the same webhook once they are older than the retention period.
 */
export class MessageTracker {
  private messages: TrackedMessage[] = [];

  constructor(private readonly filePath: string, private readonly retentionDays: number) {
    this.load();
  }

  get enabled(): boolean {
    return this.retentionDays > 0;
  }

  get count(): number {
    return this.messages.length;
  }

  record(id: string): void {
    if (!this.enabled) return;
    this.messages.push({ id, sentAt: new Date().toISOString() });
    this.save();
  }

  /**
   * Deletes tracked messages older than the retention period.
   */
  async deleteExpired(webhookUrl: string): Promise<void> {
    if (!this.enabled || this.messages.length === 0) return;

    const cutoff = Date.now() - this.retentionDays * 24 * 60 * 60 * 1000;
    const expired = this.messages.filter(m => new Date(m.sentAt).getTime() < cutoff);
    if (expired.length === 0) return;

    const batch = expired.slice(0, MAX_DELETES_PER_SWEEP);
    console.log(`Deleting ${batch.length} of ${expired.length} Discord message(s) older than ${this.retentionDays} day(s)...`);

    const done = new Set<string>();
    let deleted = 0;

    for (const msg of batch) {
      try {
        const response = await fetch(buildMessageUrl(webhookUrl, msg.id), { method: 'DELETE' });

        if (response.status === 204 || response.status === 404) {
          // 404: already deleted by hand, nothing left to do.
          done.add(msg.id);
          if (response.status === 204) deleted++;
        } else if (response.status === 429) {
          console.warn('Discord rate limit hit while deleting old messages. Will continue on the next scan.');
          break;
        } else {
          const errorText = await response.text();
          msg.failedDeletes = (msg.failedDeletes || 0) + 1;
          console.error(`Failed to delete Discord message ${msg.id}. Status: ${response.status} ${response.statusText}. Response: ${errorText}`);
          if (msg.failedDeletes >= MAX_DELETE_ATTEMPTS) {
            console.error(`Giving up on Discord message ${msg.id} after ${msg.failedDeletes} failed attempts.`);
            done.add(msg.id);
          }
        }
      } catch (error) {
        console.error(`Network error deleting Discord message ${msg.id}:`, error);
        break;
      }

      await new Promise(resolve => setTimeout(resolve, 500));
    }

    this.messages = this.messages.filter(m => !done.has(m.id));
    this.save();
    if (deleted > 0) {
      console.log(`Deleted ${deleted} old Discord message(s). ${this.messages.length} message(s) still tracked.`);
    }
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
        if (parsed && Array.isArray(parsed.messages)) {
          this.messages = parsed.messages.filter(
            (m: any) => m && typeof m.id === 'string' && typeof m.sentAt === 'string'
          );
        }
      }
    } catch (error) {
      console.error(`Failed to load Discord message list from ${this.filePath}:`, error);
    }
  }

  private save(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tempPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify({ messages: this.messages }, null, 2), 'utf-8');
      fs.renameSync(tempPath, this.filePath);
    } catch (error) {
      console.error(`Failed to save Discord message list to ${this.filePath}:`, error);
    }
  }
}

/**
 * Builds {webhook}/messages/{id}, keeping a thread_id query parameter if the webhook URL has one.
 */
function buildMessageUrl(webhookUrl: string, messageId: string): string {
  const url = new URL(webhookUrl);
  const threadId = url.searchParams.get('thread_id');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/messages/${messageId}`;
  url.search = '';
  if (threadId) url.searchParams.set('thread_id', threadId);
  return url.toString();
}

/**
 * Adds wait=true so Discord returns the created message (and its id) instead of 204.
 */
export function withWait(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  url.searchParams.set('wait', 'true');
  return url.toString();
}
