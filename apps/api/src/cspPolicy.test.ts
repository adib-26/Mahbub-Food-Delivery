import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const nginxConf = readFileSync(path.resolve(process.cwd(), '../web/nginx.conf'), 'utf8');
const dockerfile = readFileSync(path.resolve(process.cwd(), '../web/Dockerfile'), 'utf8');

describe('web Content-Security-Policy', () => {
  it('scopes connect-src and img-src to the configured API origin placeholder', () => {
    expect(nginxConf).toContain('${CSP_API_ORIGIN}');
    expect(nginxConf).toMatch(/connect-src 'self' \$\{CSP_API_ORIGIN\}/);
    expect(nginxConf).toMatch(/img-src 'self' data: blob: \$\{CSP_API_ORIGIN\} https:/);
  });

  it('defines the policy once and applies it from both locations', () => {
    expect(nginxConf.match(/set \$content_security_policy /g)).toEqual(['set $content_security_policy ']);
    expect(nginxConf.match(/add_header Content-Security-Policy \$content_security_policy always;/g)?.length).toBe(2);
  });

  it('allows Maps hosts without opening connect-src to every HTTPS origin', () => {
    expect(nginxConf).toContain('https://*.googleapis.com');
    expect(nginxConf).toContain('https://*.gstatic.com');
    const connectSrc = nginxConf.match(/connect-src [^;]+/)?.[0] ?? '';
    expect(connectSrc).not.toMatch(/(?:^|\s)https:(?:\s|$)/);
    expect(nginxConf).not.toContain('unsafe-eval');
    expect(nginxConf).not.toMatch(/script-src [^;]*'unsafe-inline'/);
  });

  it('limits envsubst to CSP_API_ORIGIN so nginx $uri is not rewritten', () => {
    expect(dockerfile).toMatch(/NGINX_ENVSUBST_FILTER=\^CSP_API_ORIGIN\$/);
  });
});
