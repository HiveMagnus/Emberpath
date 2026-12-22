import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

export function projectFile(root: string): string {
  return join(root, 'config/project.json');
}

export async function coordinatorRequest(
  root: string,
  action: 'plan' | 'apply' | 'status',
  body: unknown = {},
): Promise<unknown> {
  return new Promise((yes, no) => {
    const req = httpRequest(
      {
        socketPath: process.env.HIVE_COORDINATOR_SOCKET || join(root, 'run/coordinator.sock'),
        path: `/${action}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        timeout: 20_000,
      },
      (res) => {
        let text = '';
        res.once('error', no);
        res.on('data', (c) => {
          text += c;
          if (text.length > 2 * 1024 * 1024) res.destroy(new Error('Coordinator response exceeds size limit'));
        });
        res.once('end', () => {
          try {
            const value = JSON.parse(text);
            if (res.statusCode !== 200 && res.statusCode !== 202)
              throw new Error(value.error || 'Coordinator refused request');
            yes(value);
          } catch (e) {
            no(e);
          }
        });
      },
    );
    req.once('error', no);
    req.once('timeout', () => req.destroy(new Error('Coordinator request timed out')));
    req.end(JSON.stringify(body));
  });
}
