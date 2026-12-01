import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { InstalledApplication } from '../../shared/appShortcut';

const runFile = promisify(execFile);

export class ApplicationLauncherService {
  private listing?: Promise<InstalledApplication[]>;
  constructor(
    private roots = ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications'],
    private launch: (applicationPath: string) => Promise<void> = async applicationPath => {
      // Launch Services opens a new instance or activates the existing app.
      await runFile('/usr/bin/open', ['-a', applicationPath], { timeout: 10000 });
    },
  ) {}

  list(): Promise<InstalledApplication[]> {
    // Share concurrent scans, but refresh on the next request after completion.
    if (!this.listing) this.listing = this.scan().finally(() => { this.listing = undefined; });
    return this.listing;
  }

  private async scan(): Promise<InstalledApplication[]> {
    const visited = new Set<string>();
    const applications = new Map<string, InstalledApplication>();
    const walk = async (directory: string): Promise<void> => {
      try {
        const realDirectory = await fs.realpath(directory);
        if (visited.has(realDirectory)) return;
        visited.add(realDirectory);
        const entries = await fs.readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
          const file = path.join(directory, entry.name);
          try {
            if (!(await fs.stat(file)).isDirectory()) continue;
            if (entry.name.toLowerCase().endsWith('.app')) {
              // Do not descend into app bundles and expose their helper apps.
              if (!(await fs.stat(path.join(file, 'Contents/Info.plist'))).isFile()) continue;
              const realApp = await fs.realpath(file);
              if (!applications.has(realApp)) applications.set(realApp, { name: entry.name.slice(0, -4), path: file });
            } else if (!entry.isSymbolicLink()) {
              // A renamed .app backup still contains nested helpers. Treat it
              // as a bundle boundary even though its filename changed.
              const bundleContents = await fs.access(path.join(file, 'Contents/Info.plist')).then(() => true, () => false);
              if (!bundleContents) await walk(file);
            }
          } catch { /* An app may be removed or inaccessible during a scan. */ }
        }
      } catch { /* Personal or system application folders may be unavailable. */ }
    };
    for (const root of this.roots) await walk(root);
    return [...applications.values()].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  }

  async open(applicationPath: string): Promise<void> {
    if (!(await this.list()).some(application => application.path === applicationPath)) {
      throw new Error('That app is no longer available. Choose another app in Settings.');
    }
    await this.launch(applicationPath);
  }
}
